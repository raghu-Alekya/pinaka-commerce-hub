import { ArgumentMetadata, BadRequestException, ValidationPipe } from '@nestjs/common';

const requestFields = {
  category_name: 'categoryName',
  parent_category_id: 'parentCategoryId',
  tax_class: 'taxClass',
  category_image: 'categoryImage',
  tag_name: 'tagName',
  created_by: 'createdBy',
  updated_by: 'updatedBy',
  is_deleted: 'isDeleted',
} as const;

export class ProductTaxonomyValidationPipe extends ValidationPipe {
  override async transform(value: unknown, metadata: ArgumentMetadata) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new BadRequestException('Provide a JSON object');
    }

    const body = { ...value } as Record<string, unknown>;
    for (const [publicName, internalName] of Object.entries(requestFields)) {
      if (!Object.hasOwn(body, publicName)) continue;
      if (Object.hasOwn(body, internalName)) {
        throw new BadRequestException(`Send only one value for ${publicName}`);
      }
      body[internalName] = body[publicName];
      delete body[publicName];
    }

    const validated = await super.transform(body, metadata);
    return Object.fromEntries(Object.entries(validated).filter(([, field]) => field !== undefined));
  }
}
