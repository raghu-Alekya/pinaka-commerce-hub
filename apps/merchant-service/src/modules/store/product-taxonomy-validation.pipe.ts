import { ArgumentMetadata, BadRequestException, CallHandler, ExecutionContext, NestInterceptor, ValidationPipe, ValidationPipeOptions } from '@nestjs/common';
import { map } from 'rxjs/operators';

const requestFields = {
  parent: 'parentCategoryId',
  category_name: 'categoryName',
  parent_category_id: 'parentCategoryId',
  tax_class: 'taxClass',
  tax_percent: 'taxPercent',
  category_image: 'categoryImage',
  tag_name: 'tagName',
  created_by: 'createdBy',
  updated_by: 'updatedBy',
  is_deleted: 'isDeleted',
} as const;

export class ProductTaxonomyValidationPipe extends ValidationPipe {
  constructor(options: ValidationPipeOptions, private readonly nameField: 'categoryName' | 'tagName' = 'categoryName') {
    super(options);
  }

  override async transform(value: unknown, metadata: ArgumentMetadata) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new BadRequestException('Provide a JSON object');
    }

    const body = { ...value } as Record<string, unknown>;
    for (const [publicName, internalName] of Object.entries({ name: this.nameField, ...requestFields })) {
      if (!Object.hasOwn(body, publicName)) continue;
      if (Object.hasOwn(body, internalName)) {
        throw new BadRequestException(`Send only one value for ${publicName}`);
      }
      body[internalName] = body[publicName];
      delete body[publicName];
    }

    if (body.parentCategoryId === 0) body.parentCategoryId = null;

    const validated = await super.transform(body, metadata);
    return Object.fromEntries(Object.entries(validated).filter(([, field]) => field !== undefined));
  }
}

export function toSnakeCase(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(toSnakeCase);
  if (!value || typeof value !== 'object' || value instanceof Date) return value;

  return Object.fromEntries(Object.entries(value).map(([key, field]) => [
    key.replace(/[A-Z]/g, character => `_${character.toLowerCase()}`),
    toSnakeCase(field),
  ]));
}

export class ProductTaxonomyResponseInterceptor implements NestInterceptor {
  intercept(_context: ExecutionContext, next: CallHandler) {
    return next.handle().pipe(map(toSnakeCase));
  }
}
