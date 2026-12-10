import {
  BadRequestException,
  Inject,
  Injectable,
  InternalServerErrorException,
} from '@nestjs/common';
import { createDecipheriv, createHash } from 'node:crypto';
import { MerchantRepository } from '../merchant/merchant.repository';

export interface ProductOptionsConnection {
  wordpressUrl: string;
  wordpressJwt: string;
}

@Injectable()
export class ProductOptionsService {
  constructor(
    @Inject(MerchantRepository)
    private readonly merchantRepository: MerchantRepository,
  ) {}

  /**
   * Returns product options for a store.
   *
   * A live WordPress/WooCommerce connection is preferred, but it is not
   * required: when the store is not connected (or the live call fails) we serve
   * the options that were last synced into `public.store_categories`. If
   * neither is available we return an empty option set instead of failing the
   * request, so the catalog form can still be used.
   */
  async getForStore(merchantId: string, storeId: string) {
    const connector = await this.merchantRepository.getWebsiteConnection(storeId);
    const connected =
      connector?.status === 'CONNECTED' &&
      Boolean(connector.wordpressUrl) &&
      Boolean(connector.encryptedJwt);
    if (connected) {
      try {
        return await this.getFromConnection(
          { merchantId, storeId },
          {
            wordpressUrl: connector!.wordpressUrl!,
            wordpressJwt: this.decryptConnectorSecret(connector!.encryptedJwt!),
          },
        );
      } catch (error) {
        const cached = await this.getFromStoreCache(merchantId, storeId);
        if (cached) return cached;
        throw error;
      }
    }
    return (
      (await this.getFromStoreCache(merchantId, storeId)) ??
      this.emptyOptions(merchantId, storeId)
    );
  }

  /** Reads the options last synced from WordPress into the local catalog. */
  private async getFromStoreCache(merchantId: string, storeId: string) {
    const db = this.merchantRepository.requireDataSource();
    const [row] = await db.query(
      `SELECT payload, categories_with_tax, tags, attributes
         FROM public.store_categories
        WHERE store_id = $1::uuid AND COALESCE(is_deleted, false) = false
        LIMIT 1`,
      [storeId],
    );
    if (!row) return null;

    const withTax = row.categories_with_tax as any;
    const categories: any[] = Array.isArray(withTax)
      ? withTax
      : Array.isArray(withTax?.categories)
        ? withTax.categories
        : Array.isArray(withTax?.category)
          ? withTax.category
          : Array.isArray(row.payload)
            ? row.payload
            : [];
    const tags = Array.isArray(row.tags) ? row.tags : [];
    const attributes = Array.isArray(row.attributes) ? row.attributes : [];
    return {
      success: true,
      merchant_id: merchantId,
      store_id: storeId,
      categories,
      tags,
      tax_classes: this.taxClassesFromCategories(categories),
      attributes,
      source: 'cache',
    };
  }

  private emptyOptions(merchantId: string, storeId: string) {
    return {
      success: true,
      merchant_id: merchantId,
      store_id: storeId,
      categories: [] as any[],
      tags: [] as any[],
      tax_classes: [{ name: 'Standard', slug: '' }],
      attributes: [] as any[],
      source: 'empty',
    };
  }

  private taxClassesFromCategories(categories: any[]) {
    const seen = new Set<string>();
    for (const category of categories) {
      const value = String(category?.pos_tax_class ?? '').trim();
      if (value) seen.add(value);
    }
    return [
      { name: 'Standard', slug: '' },
      ...[...seen].map((value) => ({ name: value, slug: value })),
    ];
  }

  async getFromConnection(
    scope: { merchantId: string; storeId: string },
    params: ProductOptionsConnection,
  ) {
    const [categories, tags, classes, attributes] = await Promise.all([
      this.collect(params, 'products/categories'),
      this.collect(params, 'products/tags'),
      this.collect(params, 'taxes/classes'),
      this.collect(params, 'products/attributes'),
    ]);
    const withTerms: Record<string, unknown>[] = [];
    for (const attribute of attributes) {
      withTerms.push({
        ...attribute,
        terms: await this.collect(
          params,
          `products/attributes/${attribute.id}/terms`,
        ),
      });
    }
    return {
      success: true,
      merchant_id: scope.merchantId,
      store_id: scope.storeId,
      categories,
      tags,
      tax_classes: [
        { name: 'Standard', slug: '' },
        ...classes.filter((item) => item.slug !== '' && item.slug !== 'standard'),
      ],
      attributes: withTerms,
    };
  }

  async collect(params: ProductOptionsConnection, path: string): Promise<any[]> {
    const records: any[] = [];
    for (let page = 1; ; page++) {
      const url = new URL(
        params.wordpressUrl.replace(/\/+$/, '') + '/wp-json/wc/v3/' + path,
      );
      url.searchParams.set('per_page', '100');
      url.searchParams.set('page', String(page));
      url.searchParams.set('hide_empty', 'false');
      let response: Response;
      try {
        response = await fetch(url.toString(), {
          headers: {
            Authorization: 'Bearer ' + params.wordpressJwt,
            Accept: 'application/json',
          },
          signal: AbortSignal.timeout(30000),
        });
      } catch {
        throw new BadRequestException('Could not load product options from WordPress');
      }
      const data = await response.json().catch(() => null);
      if (!response.ok || !Array.isArray(data)) {
        throw new BadRequestException({
          message: data?.message || 'Could not load product options',
          upstreamStatus: response.status,
        });
      }
      records.push(...data);
      const totalPages = Number(response.headers.get('x-wp-totalpages'));
      if (
        data.length < 100 ||
        (totalPages > 0 && page >= totalPages) ||
        path === 'taxes/classes'
      ) {
        return records;
      }
    }
  }

  private decryptConnectorSecret(value: string): string {
    const [version, ivPart, ciphertextPart, tagPart] = value.split(':');
    if (!ivPart || !ciphertextPart || !tagPart || version !== 'v1') {
      throw new BadRequestException(
        'The saved WordPress JWT is no longer valid. Edit the website connection and save the JWT token again.',
      );
    }
    try {
      const keyValue = process.env.STORE_CONFIG_ENCRYPTION_KEY;
      const key = keyValue
        ? Buffer.from(keyValue, 'base64')
        : createHash('sha256')
            .update(process.env.AUTH_JWT_SECRET || 'pdh-local-development-secret-change-me')
            .digest();
      if (key.length !== 32) {
        throw new InternalServerErrorException(
          'STORE_CONFIG_ENCRYPTION_KEY must be a base64-encoded 32-byte key',
        );
      }
      const decipher = createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(ivPart, 'base64url'),
      );
      decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
      return Buffer.concat([
        decipher.update(Buffer.from(ciphertextPart, 'base64url')),
        decipher.final(),
      ]).toString('utf8');
    } catch (error) {
      if (error instanceof InternalServerErrorException) throw error;
      throw new BadRequestException(
        'The saved WordPress JWT was encrypted with a different server key. Edit the website connection and save the JWT token again.',
      );
    }
  }
}
