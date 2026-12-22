import { plainToInstance } from 'class-transformer';
import { validate, ValidationError } from 'class-validator';
import { CreateProductDto, CreateProductVariationDto, UpdateProductDto } from './product.dto';
import { CsvRecord } from './product-csv-parser';

export type CsvRowError = {
  row: number;
  sku?: string;
  field?: string;
  message: string;
};

export type AssembledCsvProduct = {
  row: number;
  record: CsvRecord;
  variations: Array<{ row: number; record: CsvRecord }>;
};

const PRODUCT_TYPES = new Set(['simple', 'grouped', 'external', 'variable']);

function parseProductType(value: string | undefined) {
  const parts = (value ?? '').split(',').map(part => part.trim().toLowerCase()).filter(Boolean);
  const [type = '', ...modifiers] = parts;
  return { type, modifiers, valid: (!type || PRODUCT_TYPES.has(type)) && modifiers.every(part => part === 'virtual' || part === 'downloadable') };
}

export class WooProductCsvAssembler {
  private open: AssembledCsvProduct | null = null;
  private readonly pending = new Map<string, Array<{ row: number; record: CsvRecord }>>();
  readonly errors: CsvRowError[] = [];

  push(row: number, record: CsvRecord): AssembledCsvProduct | null {
    const type = parseProductType(record.Type).type;
    if (type === 'variation') {
      this.holdVariation(row, record);
      return null;
    }
    const finished = this.open;
    const sku = (record.SKU ?? '').trim();
    const waiting = sku ? this.pending.get(sku) ?? [] : [];
    if (sku) this.pending.delete(sku);
    if (type !== 'variable' && waiting.length > 0) {
      waiting.forEach((variation) => {
        this.errors.push({
          row: variation.row,
          sku: variation.record.SKU,
          field: 'Parent',
          message: `Parent SKU '${sku}' is not a variable product`,
        });
      });
    }
    this.open = { row, record, variations: type === 'variable' ? waiting : [] };
    return finished;
  }

  finish(): AssembledCsvProduct | null {
    const finished = this.open;
    this.open = null;
    this.pending.forEach((variations, sku) => {
      variations.forEach((variation) => {
        this.errors.push({
          row: variation.row,
          sku: variation.record.SKU,
          field: 'Parent',
          message: `Parent SKU '${sku}' was not found in the CSV`,
        });
      });
    });
    this.pending.clear();
    return finished;
  }

  private holdVariation(row: number, record: CsvRecord) {
    const parentSku = (record.Parent ?? '').trim();
    if (!parentSku) {
      this.errors.push({ row, sku: record.SKU, field: 'Parent', message: 'Variation parent SKU is required' });
      return;
    }
    if (this.open && (this.open.record.SKU ?? '').trim() === parentSku) {
      this.open.variations.push({ row, record });
      return;
    }
    const waiting = this.pending.get(parentSku) ?? [];
    waiting.push({ row, record });
    this.pending.set(parentSku, waiting);
  }
}

export async function mapCsvProduct(product: AssembledCsvProduct, partial = false): Promise<{ dto: CreateProductDto | UpdateProductDto; warnings: CsvRowError[] } | { errors: CsvRowError[] }> {
  const errors: CsvRowError[] = [];
  const warnings: CsvRowError[] = [];
  const record = product.record;
  const sku = (record.SKU ?? '').trim();
  const parsedType = parseProductType(record.Type);
  const type = parsedType.type || (partial ? '' : 'simple');
  const name = (record.Name ?? '').trim();

  if (!parsedType.valid) {
    errors.push({ row: product.row, sku, field: 'Type', message: `Unsupported Type '${record.Type}'; use simple, grouped, external, or variable, optionally followed by virtual or downloadable` });
  }
  if (!name && !partial) {
    errors.push({ row: product.row, sku, field: 'Name', message: 'Name is required' });
  }

  const regularPrice = optionalPrice(record['Regular price'], product.row, sku, 'Regular price', errors);
  const salePrice = optionalPrice(record['Sale price'], product.row, sku, 'Sale price', errors);
  const status = publishedStatus(record.Published, product.row, sku, errors);
  const stockQuantity = optionalInteger(record.Stock, product.row, sku, 'Stock', errors);
  const variations = product.variations.flatMap((variation) => {
    const mapped = mapVariation(variation.row, variation.record, errors, warnings);
    return mapped ? [mapped] : [];
  });
  const images = text(record.Images) ? imageList(record.Images, product.row, sku, warnings) : [];
  const tagNames = commaTerms(record.Tags).map(tag => tag.name.toLowerCase());
  const vegetarian = tagNames.some(name => name === 'veg' || name === 'vegetarian');
  const nonVegetarian = tagNames.some(name => ['non-veg', 'non veg', 'nonvegetarian', 'non-vegetarian'].includes(name));
  if (vegetarian && nonVegetarian) errors.push({ row: product.row, sku, field: 'Tags', message: 'Choose either a Veg or Non-veg tag, not both' });

  if (errors.length > 0) return { errors };

  const plainDto = {
    ...(type ? { type } : {}),
    ...(parsedType.modifiers.includes('virtual') ? { virtual: true } : {}),
    ...(parsedType.modifiers.includes('downloadable') ? { downloadable: true } : {}),
    ...(name ? { name } : {}),
    sku: sku || undefined,
    status,
    featured: flag(record['Is featured?']),
    catalog_visibility: allowed(record['Visibility in catalog'], ['visible', 'catalog', 'search', 'hidden']),
    description: text(record.description),
    short_description: text(record['Short description']),
    regular_price: regularPrice,
    sale_price: salePrice,
    tax_status: allowed(record['Tax status'], ['taxable', 'shipping', 'none']),
    tax_class: text(record['Tax class']),
    manage_stock: stockQuantity !== undefined ? true : undefined,
    stock_quantity: stockQuantity,
    stock_status: stockStatus(record['In stock?']),
    backorders: backorders(record['Backorders allowed?']),
    sold_individually: flag(record['Sold individually?']),
    weight: text(record['Weight (lbs)']),
    dimensions: dimensions(record),
    reviews_allowed: flag(record['Allow customer reviews?']),
    purchase_note: text(record['Purchase note']),
    shipping_class: text(record['Shipping class']),
    external_url: text(record['External URL']),
    button_text: text(record['Button text']),
    ...(text(record.Categories) ? { categories: categoryTerms(record.Categories) } : {}),
    ...(text(record.Tags) ? { tags: commaTerms(record.Tags) } : {}),
    is_veg: vegetarian ? true : nonVegetarian ? false : null,
    ...(images.length ? { images } : {}),
    ...(attributeList(record, false).length ? { attributes: attributeList(record, false) } : {}),
    ...(type === 'variable' && (!partial || variations.length > 0) ? { variations } : {}),
  };
  const dto = partial
    ? plainToInstance(UpdateProductDto, plainDto)
    : plainToInstance(CreateProductDto, plainDto);
  const validationErrors = flattenValidationErrors(product.row, sku, await validate(dto));
  if (validationErrors.length > 0) return { errors: validationErrors };
  return { dto, warnings };
}

function mapVariation(row: number, record: CsvRecord, errors: CsvRowError[], warnings: CsvRowError[]): CreateProductVariationDto | null {
  const sku = (record.SKU ?? '').trim();
  const before = errors.length;
  const variation = {
    sku: sku || undefined,
    description: text(record.description),
    regular_price: optionalPrice(record['Regular price'], row, sku, 'Regular price', errors),
    sale_price: optionalPrice(record['Sale price'], row, sku, 'Sale price', errors),
    status: publishedStatus(record.Published, row, sku, errors),
    tax_status: allowed(record['Tax status'], ['taxable', 'shipping', 'none']),
    tax_class: text(record['Tax class']),
    useParentTax: !text(record['Tax status']) && !text(record['Tax class']),
    manage_stock: (record.Stock ?? '').trim() !== '',
    stock_quantity: optionalInteger(record.Stock, row, sku, 'Stock', errors),
    stock_status: stockStatus(record['In stock?']),
    backorders: backorders(record['Backorders allowed?']),
    weight: text(record['Weight (lbs)']),
    dimensions: dimensions(record),
    image: imageList(record.Images, row, sku, warnings)[0],
    attributes: attributeList(record, true),
  };
  if (errors.length > before) return null;
  return plainToInstance(CreateProductVariationDto, variation);
}

function optionalPrice(value: string | undefined, row: number, sku: string, field: string, errors: CsvRowError[]) {
  const rawPrice = (value ?? '').trim();
  if (!rawPrice) return undefined;
  const price = rawPrice.replace(/^\$\s*/, '').replace(/,/g, '');
  if (!/^[0-9]{1,10}(?:\.[0-9]{1,2})?$/.test(price)) {
    errors.push({ row, sku, field, message: 'Invalid price' });
    return undefined;
  }
  return price;
}

function optionalInteger(value: string | undefined, row: number, sku: string, field: string, errors: CsvRowError[]) {
  const textValue = (value ?? '').trim();
  if (!textValue) return undefined;
  if (!/^\d+$/.test(textValue)) {
    errors.push({ row, sku, field, message: 'Invalid whole number' });
    return undefined;
  }
  return Number(textValue);
}

function publishedStatus(value: string | undefined, row: number, sku: string, errors: CsvRowError[]) {
  const status = (value ?? '').trim().toLowerCase();
  if (!status) return undefined;
  if (status === '1' || status === 'publish' || status === 'active') return 'active';
  if (status === '0' || status === 'draft' || status === 'private' || status === 'inactive') return 'inactive';
  errors.push({ row, sku, field: 'Published', message: 'Published must be 1 or 0' });
  return undefined;
}

function stockStatus(value: string | undefined) {
  const status = (value ?? '').trim().toLowerCase();
  if (status === '1' || status === 'yes' || status === 'instock') return 'instock';
  if (status === '0' || status === 'no' || status === 'outofstock') return 'outofstock';
  if (status === 'onbackorder') return 'onbackorder';
  return undefined;
}

function backorders(value: string | undefined) {
  const status = (value ?? '').trim().toLowerCase();
  if (status === '1' || status === 'yes') return 'yes';
  if (status === '0' || status === 'no') return 'no';
  if (status === 'notify') return 'notify';
  return undefined;
}

function flag(value: string | undefined) {
  const status = (value ?? '').trim().toLowerCase();
  if (status === '1' || status === 'yes' || status === 'true') return true;
  if (status === '0' || status === 'no' || status === 'false') return false;
  return undefined;
}

function allowed(value: string | undefined, choices: string[]) {
  const status = (value ?? '').trim().toLowerCase();
  return choices.includes(status) ? status : undefined;
}

function text(value: string | undefined) {
  const trimmed = (value ?? '').trim();
  return trimmed || undefined;
}

function dimensions(record: CsvRecord) {
  const length = text(record['Length (in)']);
  const width = text(record['Width (in)']);
  const height = text(record['Height (in)']);
  if (!length && !width && !height) return undefined;
  return { length, width, height };
}

function categoryTerms(value: string | undefined) {
  return (value ?? '').split(/[|,]/).map((path) => path.trim()).filter(Boolean).map((path) => {
    const names = path.split('>').map((name) => name.trim()).filter(Boolean);
    const name = names.at(-1) || path;
    return { name, path: names.length ? names : [name], slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') };
  });
}

function commaTerms(value: string | undefined) {
  return (value ?? '').split(/[|,]/).map((name) => name.trim()).filter(Boolean).map((name) => ({
    name,
    slug: name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''),
  }));
}

function imageList(value: string | undefined, row: number, sku: string, warnings: CsvRowError[]) {
  return (value ?? '').split(',').map((entry) => entry.trim().split(/\s+-\s+/)[0].trim().replace(/^['"]+|['"]+$/g, '')).filter(Boolean).flatMap((src) => {
    if (/^(?:https?:\/\/|\/uploads\/)/i.test(src)) return [{ src }];
    warnings.push({
      row,
      sku,
      field: 'Images',
      message: 'Local image paths cannot be read from the CSV. Use a public image URL or upload the image separately.',
    });
    return [];
  });
}

function attributeList(record: CsvRecord, variation: boolean) {
  const attributes: Record<string, unknown>[] = [];
  for (let index = 1; index <= 5; index += 1) {
    const name = text(record[`Attribute ${index} name`]);
    const values = text(record[`Attribute ${index} value(s)`]);
    if (!name || (variation && !values)) continue;
    attributes.push(variation
      ? { name, option: values }
      : { name, options: values ? [...new Map(values.split(/[|,]/).map((option) => option.trim()).filter(Boolean).map((option) => [option.toLowerCase(), option])).values()] : [], visible: true, variation: true, position: index - 1 });
  }
  return attributes;
}

function flattenValidationErrors(row: number, sku: string, errors: ValidationError[], fieldPrefix = ''): CsvRowError[] {
  return errors.flatMap((error) => {
    const field = `${fieldPrefix}${error.property}`;
    const own: CsvRowError[] = Object.values(error.constraints ?? {}).map((message) => ({ row, sku, field, message }));
    return own.concat(flattenValidationErrors(row, sku, error.children ?? [], `${field}.`));
  });
}
