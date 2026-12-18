import { storeSetup } from '../master/store-setup/store-setup';
import { ValidationPipe, HttpCode, Inject, Controller, Get, Post, Put, Patch, Delete, Param, Body, Query, Req, UploadedFile, UseGuards, UseInterceptors, NotFoundException, BadRequestException, ConflictException, InternalServerErrorException, ForbiddenException } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { Public } from '@pinaka-delivery-hub/auth';
import { MerchantRepository, DataSyncActor } from '../merchant/merchant.repository';
import { RequireAuth } from '../shared/session-auth.guard';
import { isWebConsoleRequest } from '../shared/console-access';
import { BusinessType, RetailSubCategory, KycStatus, MerchantStatus } from '../../entities/merchant.entity';
import { PlanCode } from '../../entities/subscription.entity';
import { CreateStoreDto, CreateStoresDto, UpdateStoreDto } from './store.dto';
import { SaveStoreEmployeesDto, AssignStoreEmployeeLoginPinDto, StoreEmployeeAssignmentDto, UpdateStoreEmployeeAssignmentDto } from '../master/store-setup/store-setup.dto';
import { WebsiteConnectionEntity } from '../../entities/website-connection.entity';
import { ProductOptionsService } from './product-options.service';
import { PosEmployeeCatalogGuard } from './pos-employee-catalog.guard';
import { MediaLibraryRepository } from './media-library.repository';
import { ProductService } from './products/product.service';
import { CreateProductDto, UpdateProductDto } from './products/product.dto';
import { requireRestaurantStore, storeLayoutScope, type StoreLayoutRequest } from './store-layout-access';

type ProductImageUpload = { buffer: Buffer; mimetype: string };
type ConnectorRequest = {
  headers?: { 'x-pch-web-console'?: string };
  user?: { role?: string; accountType?: string; merchantId?: string };
};
const productImageUpload = FileInterceptor('image', {
  storage: require('multer').memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
  fileFilter: (_request: unknown, file: ProductImageUpload, callback: (error: Error | null, accept: boolean) => void) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype);
    callback(allowed ? null : new BadRequestException('Product image must be JPG, PNG, or WebP'), allowed);
  },
});

@Controller(['api/v1', 'connector/api/v1'])
export class AppController {
  constructor(
    @Inject(MerchantRepository) private readonly merchantRepository: MerchantRepository,
    @Inject(ProductOptionsService) private readonly productOptionsService: ProductOptionsService,
    @Inject(MediaLibraryRepository) private readonly mediaLibrary: MediaLibraryRepository,
    @Inject(ProductService) private readonly productService: ProductService,
  ) {}

  @Get('data-sync/get-data-changes')
  @RequireAuth()
  getProductDataChanges(@Query('device_id') deviceId: string, @Query('merchant_id') merchantId: string, @Query('store_id') storeId: string, @Query('deviceCode') deviceCode: string, @Query('device_code') snakeDeviceCode: string, @Req() request: { user?: DataSyncActor }) {
    return this.merchantRepository.getProductDataChanges(deviceId ?? deviceCode ?? snakeDeviceCode, merchantId, storeId, request.user);
  }

  @Post('data-sync/update-data-count')
  @HttpCode(200)
  @RequireAuth()
  acknowledgeProductDataChanges(@Body() body: { device_id?: string; deviceCode?: string; device_code?: string; merchant_id?: string; store_id?: string; last_sync_version?: number }, @Req() request: { user?: DataSyncActor }) {
    return this.merchantRepository.acknowledgeProductDataChanges(body?.device_id ?? body?.deviceCode ?? body?.device_code, body?.last_sync_version, body?.merchant_id, body?.store_id, request.user);
  }

  private async syncOrderOutStore(merchant_id: string, store_id: string): Promise<void> {
    const port = process.env.CONNECTOR_SERVICE_PORT || '3001';
    const url = `http://127.0.0.1:${port}/connectors/api/v1/orderout/merchants/${encodeURIComponent(merchant_id)}/stores/${encodeURIComponent(store_id)}/restaurant`;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(20000),
      });
      if (!response.ok) {
        const body = await response.text();
        console.error(`[OrderOut store sync] store ${store_id} failed ${response.status}: ${body}`);
      }
    } catch (error) {
      console.error(`[OrderOut store sync] store ${store_id} failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private toBusinessType(value?: string): BusinessType {
    return value?.toUpperCase() === 'RESTAURANT' ? BusinessType.RESTAURANT : BusinessType.RETAIL;
  }

  private toPlanCode(value?: string): PlanCode {
    return (value?.trim().toUpperCase() || '') as PlanCode;
  }

  private async requireMasterPlan(code: string) {
    const plan = await this.merchantRepository.getPlanByIdOrCode(code);
    if (!plan || plan.status !== 'ACTIVE' || plan.isDeleted) throw new BadRequestException('Select an active commercial plan');
  }

  private toBillingCycle(value?: string): 'MONTHLY' | 'ANNUAL' | 'FREE_TRIAL' {
    if (value?.toUpperCase() === 'ANNUAL') return 'ANNUAL';
    if (value?.toUpperCase() === 'FREE TRIAL') return 'FREE_TRIAL';
    return 'MONTHLY';
  }

  private validateWizardPayload(body: any) {
    const required = ['merchantId', 'businessName', 'legalBusinessName', 'businessType', 'country', 'state', 'firstName', 'lastName', 'email', 'phone', 'plan'];
    const missing = required.filter((field) => !String(body[field] ?? '').trim());
    if (!Array.isArray(body.stores) || body.stores.length === 0) missing.push('stores');
    (Array.isArray(body.stores) ? body.stores : []).forEach((store: any, index: number) => {
      ['name', 'id', 'url', 'address', 'city', 'state', 'zip'].forEach((field) => {
        if (!String(store?.[field] ?? '').trim()) missing.push(`stores[${index}].${field}`);
      });
    }); 
    if (missing.length) throw new BadRequestException(`Missing required fields: ${missing.join(', ')}`);
  }

  private merchantFields(body: any) {
    return {
      id: body.merchantId,
      businessName: body.businessName.trim(),
      legalBusinessName: body.legalBusinessName.trim(),
      businessType: this.toBusinessType(body.businessType),
      retailSubCategory: body.retailSubCategory?.toUpperCase() || (body.businessType?.toUpperCase() === 'GROCERY' ? RetailSubCategory.GROCERY : body.businessType?.toUpperCase() === 'CONVENIENCE' ? RetailSubCategory.CONVENIENCE : undefined),
      ownerName: `${body.firstName.trim()} ${body.lastName.trim()}`,
      firstName: body.firstName.trim(),
      lastName: body.lastName.trim(),
      email: body.email.trim().toLowerCase(),
      phone: body.phone.trim(),
      alternatePhone: body.alternatePhone?.trim() || undefined,
      jobTitle: body.jobTitle?.trim() || undefined,
      billingContact: body.billingContact !== false,
      taxId: body.taxId?.trim() || undefined,
      country: body.country.trim(),
      state: body.state.trim(),
      city: body.city?.trim() || undefined,
      postalCode: body.postalCode?.trim() || undefined,
      businessAddress: body.businessAddress?.trim() || undefined,
      status: MerchantStatus.ACTIVE,
      onboardingStep: 'COMPLETED',
    };
  }

  private async saveWizardStores(merchantId: string, stores: any[], country: string, editing = false) {
    return Promise.all(stores.map(async (store) => {
      const fields = {
      id: store.id.trim(),
      storeName: store.name.trim(),
      storeCode: store.id.trim(),
      baseUrl: store.url?.trim(),
      storeWebsiteUrl: store.url?.trim(),
      storeEmail: store.email?.trim(),
      phone: store.phone?.trim() || '',
      storeType: store.type?.trim().toUpperCase() || 'RETAIL',
      address: { street: store.address.trim(), city: store.city.trim(), state: store.state.trim(), zipCode: store.zip.trim(), country },
      currency: store.currency?.trim().toUpperCase() || 'USD',
      timezone: store.timezone?.trim() || 'UTC',
      status: store.status?.trim().toUpperCase() || 'ACTIVE',
    };
      const existing = editing ? await this.merchantRepository.getStoreById(fields.id) : null;
      const saved = existing
        ? await this.merchantRepository.updateStore(fields.id, fields)
        : await this.merchantRepository.createStore(merchantId, fields);
      if (saved && store.employees) await this.attachStoreEmployees(merchantId, saved.id, store.employees);
      return saved;
    }));
  }

  private async attachStoreEmployees(merchantId: string, storeId: string, employees?: StoreEmployeeAssignmentDto[]) {
    if (!employees?.length) return null;
    await this.merchantRepository.saveStoreEmployees(merchantId, storeId, employees);
    const saved = await this.merchantRepository.listStoreEmployees(merchantId, storeId);
    await this.syncStoreEmployeePhotos(saved);
    return saved;
  }

  private async syncStoreEmployeePhotos(employees: Array<Record<string, unknown>>) {
    await Promise.all(employees.map(employee => this.mediaLibrary.registerEmployeeProfilePhoto(
      String(employee.storeId || ''), String(employee.employeeId || ''),
    )));
  }


  async createMerchantFromWizard(@Body() body: any) {
    this.validateWizardPayload(body);
    await this.requireMasterPlan(body.plan);
    const existing = await this.merchantRepository.getMerchantById(body.merchantId);
    if (existing.merchant) throw new ConflictException(`Merchant ID '${body.merchantId}' already exists`);

    const merchant = await this.merchantRepository.createMerchant(this.merchantFields(body));
    const stores = await this.saveWizardStores(merchant.id, body.stores, body.country);
    const subscription = await this.merchantRepository.createOrUpdateSubscription(merchant.id, {
      planCode: this.toPlanCode(body.plan),
      billingCycle: this.toBillingCycle(body.billingCycle),
      trialDays: Number(body.trialPeriod) || 0,
    });
    await this.merchantRepository.recordAuditLog('MERCHANT_ONBOARDING_COMPLETED', merchant.id, undefined, merchant.email, { storeCount: stores.length, plan: subscription.planCode });
    return { success: true, message: 'Merchant created successfully', merchant, stores, subscription };
  }


  async updateMerchantFromWizard(@Param('id') id: string, @Body() body: any) {
    this.validateWizardPayload({ ...body, merchantId: id });
    await this.requireMasterPlan(body.plan);
    const current = await this.merchantRepository.getMerchantById(id);
    if (!current.merchant) throw new NotFoundException('Merchant not found');
    const ids = body.stores.map((store: any) => store.id.trim());
    if (new Set(ids).size !== ids.length) throw new ConflictException('Each store must have a unique ID');
    for (const storeId of ids) {
      const store = await this.merchantRepository.getStoreById(storeId);
      if (store && !(await this.merchantRepository.storeMatchesMerchant(store, id))) throw new ConflictException('Store belongs to another merchant');
    }
    const merchant = await this.merchantRepository.updateMerchant(id, this.merchantFields({ ...body, merchantId: id }));
    if (!merchant) throw new NotFoundException(`Merchant with ID '${id}' not found`);
    const subscription = await this.merchantRepository.createOrUpdateSubscription(id, {
      planCode: this.toPlanCode(body.plan), billingCycle: this.toBillingCycle(body.billingCycle), trialDays: Number(body.trialPeriod) || 0,
    });
    const stores = await this.saveWizardStores(id, body.stores, body.country, true);
    return { success: true, message: 'Merchant updated successfully', merchant, stores, subscription };
  }

  @Post('ids/:kind')
  async allocateId(@Param('kind') kind: string) {
    if (kind !== 'merchant' && kind !== 'store') throw new BadRequestException('Unknown ID type');
    return { id: await this.merchantRepository.allocateId(kind) };
  }

  @Public()
  @Get('health')
  health() {
    return {
      status: 'ok',
      service: 'merchant-service',
      version: '2.0.0 (PCH Module 1)',
      timestamp: new Date().toISOString(),
    };
  }

  // --- Step-by-Step Onboarding Endpoints ---

  @Post('onboarding/step1-business')
  async step1Business(@Body() body: { businessName: string; businessType?: BusinessType; retailSubCategory?: RetailSubCategory; ownerName: string; email: string; phone: string }) {
    if (!body.businessName || !body.email || !body.ownerName) {
      throw new BadRequestException('businessName, email, and ownerName are required');
    }
    const merchant = await this.merchantRepository.createMerchant({
      businessName: body.businessName,
      businessType: body.businessType || BusinessType.RETAIL,
      retailSubCategory: body.retailSubCategory,
      ownerName: body.ownerName,
      email: body.email,
      phone: body.phone,
      onboardingStep: 'STEP2_STORE',
    });
    return { success: true, step: 1, merchantId: merchant.id, merchant };
  }

  @Post('onboarding/step2-store')
  async step2Store(@Body() body: { merchantId: string; storeName: string; storeCode?: string; storeType?: string; address?: any; currency?: string; taxRate?: number }) {
    if (!body.merchantId || !body.storeName) {
      throw new BadRequestException('merchantId and storeName are required');
    }
    const store = await this.merchantRepository.createStore(body.merchantId, body);
    return { success: true, step: 2, storeId: store.id, activationPin: store.activationPin, store };
  }

  @Post('onboarding/step3-plan')
  async step3Plan(@Body() body: { merchantId: string; planCode: PlanCode; billingCycle?: 'MONTHLY' | 'ANNUAL' }) {
    if (!body.merchantId || !body.planCode) {
      throw new BadRequestException('merchantId and planCode are required');
    }
    const sub = await this.merchantRepository.createOrUpdateSubscription(body.merchantId, body);
    return { success: true, step: 3, subscriptionId: sub.id, entitlements: sub.entitlements, subscription: sub };
  }

  // --- All-in-One Complete Wizard Submission ---
  @Post('onboarding/complete')
  async completeOnboarding(@Body() body: any) {
    const merchant = await this.merchantRepository.createMerchant({
      businessName: body.businessName || 'Fresh Mart Organics LLC',
      businessType: body.businessType || BusinessType.RETAIL,
      retailSubCategory: body.retailSubCategory || (body.businessType === BusinessType.RETAIL ? RetailSubCategory.GROCERY : undefined),
      ownerName: body.ownerName || 'Alex Johnson',
      email: body.email || 'alex@freshmart.com',
      phone: body.phone || '+1 (555) 234-5678',
      taxId: body.taxId || '12-3456789',
      kycStatus: KycStatus.VERIFIED,
      status: MerchantStatus.ACTIVE,
      onboardingStep: 'COMPLETED',
    });

    const store = await this.merchantRepository.createStore(merchant.id, {
      storeName: body.storeName || `${merchant.businessName} - Main Store`,
      storeCode: body.storeCode,
      storeType: body.businessType || 'GROCERY',
      address: body.address || { street: '123 Main St', city: 'Austin', state: 'TX', zipCode: '78701', country: 'USA' },
      taxRate: body.taxRate || 8.25,
    });

    const subscription = await this.merchantRepository.createOrUpdateSubscription(merchant.id, {
      planCode: body.planCode || PlanCode.PRO,
    });

    return {
      success: true,
      message: 'Merchant onboarding completed successfully. Store is active!',
      merchant,
      store,
      subscription,
      terminalPairingPin: store.activationPin,
    };
  }

  // --- Flutter POS Activation by 6-Digit PIN ---
  @Public()
  @Post('stores/activate-terminal')
  async activateTerminal(@Body('activationPin') activationPin: string) {
    if (!activationPin || activationPin.trim().length !== 6) {
      throw new BadRequestException('A valid 6-digit activation PIN is required');
    }
    const result = await this.merchantRepository.activateTerminalByPin(activationPin.trim());
    if (!result.success) {
      throw new NotFoundException(result.message);
    }
    return {
      success: true,
      message: 'Terminal paired successfully with store!',
      store: result.store,
      entitlements: result.entitlements,
      sessionToken: `jwt_session_${Date.now()}_token`,
    };
  }

  /**
   * Website Connection tab: save WordPress URL and JWT (screenshot Save JWT Token).
   * Path matches production `/connector/api/v1/stores/:storeId/connector`.
   */
  @Put('stores/:storeId/connector')
  async saveWebsiteConnector(
    @Param('storeId') storeId: string,
    @Body() body: { wordpressUrl?: string; wordpressJwt?: string; merchantId?: string },
    @Req() request: ConnectorRequest,
  ) {
    const store = await this.merchantRepository.getStoreById(storeId);
    if (!store) throw new NotFoundException(`Store '${storeId}' not found`);
    await this.assertWebsiteConnectorAccess(store, request);
    const existing = await this.merchantRepository.getWebsiteConnection(storeId);
    const wordpressUrl = this.validateWordPressUrl(body.wordpressUrl);
    const replacementJwt = body.wordpressJwt?.trim();
    if (!replacementJwt && !existing?.encryptedJwt) {
      throw new BadRequestException('wordpressJwt is required');
    }
    const wordpressJwt = replacementJwt
      ? replacementJwt
      : this.decryptConnectorSecret(existing!.encryptedJwt);

    const test = await this.pingWordPress(wordpressUrl, wordpressJwt);
    const connection = await this.merchantRepository.saveWebsiteConnection({
      storeId: store.id,
      merchantId: store.merchantId,
      wordpressUrl,
      encryptedJwt: replacementJwt
        ? this.encryptConnectorSecret(replacementJwt)
        : existing!.encryptedJwt,
      status: test.ok ? 'CONNECTED' : 'NOT_CONNECTED',
      lastTestedAt: new Date(),
      lastTestMessage: test.message,
    });
    await this.merchantRepository.recordAuditLog(
      'STORE_WEBSITE_CONNECTOR_UPDATED',
      store.merchantId,
      store.id,
      'merchant',
      { provider: 'WORDPRESS', wordpressUrl, status: connection.status },
    );
    return {
      success: true,
      message: test.ok ? 'Website connected. JWT token saved.' : 'JWT saved, but the WordPress site could not be verified.',
      storeId: store.id,
      merchantId: store.merchantId,
      connector: this.toPublicConnector(connection),
    };
  }

  @Post('stores/:storeId/connector/test')
  async testWebsiteConnector(
    @Param('storeId') storeId: string,
    @Body() body: { wordpressUrl?: string; wordpressJwt?: string },
    @Req() request: ConnectorRequest,
  ) {
    const store = await this.merchantRepository.getStoreById(storeId);
    if (!store) throw new NotFoundException(`Store '${storeId}' not found`);
    await this.assertWebsiteConnectorAccess(store, request);
    const existing = await this.merchantRepository.getWebsiteConnection(storeId);
    const wordpressUrl = this.validateWordPressUrl(body.wordpressUrl || existing?.wordpressUrl);
    const wordpressJwt = body.wordpressJwt?.trim();
    if (!wordpressJwt) throw new BadRequestException('wordpressJwt is required to test the connection');
    const test = await this.pingWordPress(wordpressUrl, wordpressJwt);
    return {
      success: test.ok,
      status: test.ok ? 'CONNECTED' : 'NOT_CONNECTED',
      message: test.message,
      wordpressUrl,
    };
  }

  @Get('stores/:storeId/connector')
  async getWebsiteConnector(
    @Param('storeId') storeId: string,
    @Req() request: ConnectorRequest,
  ) {
    const store = await this.merchantRepository.getStoreById(storeId);
    if (!store) throw new NotFoundException(`Store '${storeId}' not found`);
    await this.assertWebsiteConnectorAccess(store, request);
    const connection = await this.merchantRepository.getWebsiteConnection(storeId);
    return {
      success: true,
      storeId,
      storeName: store.storeName,
      connector: this.toPublicConnector(connection),
    };
  }

  @Post('stores/:storeId/catalog/sync')
  async syncStoreCatalogFromWebsite(
    @Param('storeId') storeId: string,
    @Req() request: ConnectorRequest,
  ) {
    const store = await this.merchantRepository.getStoreById(storeId);
    if (!store) throw new NotFoundException(`Store '${storeId}' not found`);
    await this.assertWebsiteConnectorAccess(store, request);
    const connector = await this.merchantRepository.getWebsiteConnector(storeId);
    if (!connector?.encryptedJwt || !connector.wordpressUrl) {
      throw new BadRequestException('Connect the WordPress site before syncing the catalog');
    }
    const catalog = await this.syncStoreCatalog(
      store.merchantId,
      store.id,
      connector.wordpressUrl,
      this.decryptConnectorSecret(connector.encryptedJwt),
    );
    return {
      success: true,
      message: 'Store catalog synced from WordPress.',
      storeId: store.id,
      merchantId: store.merchantId,
      catalog,
    };
  }

  @Post('stores/:storeId/catalog/sync/products')
  async syncStoreProductsFromWebsite(
    @Param('storeId') storeId: string,
    @Req() request: ConnectorRequest,
  ) {
    const connection = await this.requireWordPressConnection(storeId, request);
    const count = await this.merchantRepository.syncStoreProductsFromWordPress(connection);
    return {
      success: true,
      message: `Synced ${count} products.`,
      storeId: connection.storeId,
      productCount: count,
    };
  }

  @Post('stores/:storeId/catalog/sync/categories')
  async syncStoreCategoriesFromWebsite(
    @Param('storeId') storeId: string,
    @Req() request: ConnectorRequest,
  ) {
    const connection = await this.requireWordPressConnection(storeId, request);
    // Fetch the full WooCommerce taxonomy so child categories are included too.
    const count = await this.merchantRepository.syncStoreCategoriesFromWordPress({
      ...connection,
      includeAll: true,
    });
    let categoryTaxCount = 0;
    try {
      categoryTaxCount = await this.merchantRepository.syncCategoryWithTax(connection);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      throw new BadRequestException(
        `Synced ${count} categories, but category tax sync failed: ${message}`,
      );
    }
    return {
      success: true,
      message: `Synced ${count} categories and ${categoryTaxCount} categories with tax.`,
      storeId: connection.storeId,
      categoryCount: count,
      categoryTaxCount,
    };
  }

  @Post('stores/:storeId/catalog/sync/attributes')
  async syncStoreAttributesFromWebsite(
    @Param('storeId') storeId: string,
    @Req() request: ConnectorRequest,
  ) {
    const connection = await this.requireWordPressConnection(storeId, request);
    const count = await this.merchantRepository.syncStoreAttributesFromWordPress(connection);
    return {
      success: true,
      message: `Synced ${count} attributes.`,
      storeId: connection.storeId,
      attributeCount: count,
    };
  }

  @Post('stores/:storeId/catalog/sync/tags')
  async syncStoreTagsFromWebsite(
    @Param('storeId') storeId: string,
    @Req() request: ConnectorRequest,
  ) {
    const connection = await this.requireWordPressConnection(storeId, request);
    const count = await this.merchantRepository.syncStoreTagsFromWordPress(connection);
    return {
      success: true,
      message: `Synced ${count} tags.`,
      storeId: connection.storeId,
      tagCount: count,
    };
  }

  @Post('merchants/:merchantId/stores/:storeId/catalog/products')
  @RequireAuth()
  @UseInterceptors(productImageUpload)
  async createStoreProduct(@Param('merchantId') merchantId: string, @Param('storeId') storeId: string,
    @Body() input: Record<string, unknown>, @Req() request: { headers?: Record<string, unknown>; user?: { id?: string; merchantId?: string; storeId?: string; role?: string } },
    @UploadedFile() image?: ProductImageUpload) {
    return this.mutateStoreProduct(merchantId, storeId, input, request, image);
  }

  @Put('merchants/:merchantId/stores/:storeId/catalog/products/:productId')
  @RequireAuth()
  @UseInterceptors(productImageUpload)
  updateStoreProduct(@Param('merchantId') merchantId: string, @Param('storeId') storeId: string, @Param('productId') productId: string,
    @Body() input: Record<string, unknown>, @Req() request: { headers?: Record<string, unknown>; user?: { id?: string; merchantId?: string; storeId?: string; role?: string } },
    @UploadedFile() image?: ProductImageUpload) {
    return this.mutateStoreProduct(merchantId, storeId, input, request, image, productId);
  }

  @Delete('merchants/:merchantId/stores/:storeId/catalog/products/:productId/variations/:variationId')
  @RequireAuth()
  async deleteStoreProductVariation(
    @Param('merchantId') merchantId: string,
    @Param('storeId') storeId: string,
    @Param('productId') productId: string,
    @Param('variationId') variationId: string,
    @Req() request: { user?: { id?: string; merchantId?: string; storeId?: string; role?: string } },
  ) {
    if (!/^[1-9]\d*$/.test(productId) || !/^[1-9]\d*$/.test(variationId)) {
      throw new BadRequestException('productId and variationId must be positive WooCommerce IDs');
    }
    const { store, params } = await this.productCatalogConnection(merchantId, storeId, request.user);
    const data = await this.productWriteRequest(params, `products/${productId}/variations/${variationId}?force=true`, 'DELETE');

    let synced = false;
    try {
      const parent = await this.productWriteRequest(params, `products/${productId}`, 'GET');
      await this.merchantRepository.upsertStoreProductRecords(store.id, [parent], variationId);
      synced = true;
    } catch {
      // The variation has already been deleted in WooCommerce.
    }
    return {
      success: true, merchant_id: store.merchant_id, store_id: store.id, data, synced,
      message: synced ? 'Product variation deleted successfully.'
        : 'Variation deleted in WordPress. Run catalog sync to refresh the local product catalog.',
    };
  }

  @Delete('merchants/:merchantId/stores/:storeId/catalog/products/:productId')
  @RequireAuth()
  async deleteStoreProduct(@Param('merchantId') merchantId: string, @Param('storeId') storeId: string, @Param('productId') productId: string,
    @Req() request: { user?: { id?: string; merchantId?: string; storeId?: string; role?: string } }) {
    if (!/^(?:[1-9]\d*|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(productId)) {
      throw new BadRequestException('productId must be a positive WooCommerce product ID or a catalog UUID');
    }
    const store = await this.resolveCatalogStore(merchantId, storeId, request.user);
    const params = await this.optionalCatalogParams(store.id);
    // Remove the local catalog entry first. This makes the local PCH catalog
    // authoritative for the UI while WooCommerce processes the trash action.
    await this.merchantRepository.removeStoreProductFromCatalog(store.id, productId);
    await this.merchantRepository.deleteLocalCatalogProduct(store.id, productId);
    if (!params) {
      return { success: true, merchant_id: store.merchant_id, store_id: store.id, data: { id: productId }, synced: true, source: 'local',
        message: 'Product deleted from the local PCH catalog (WordPress is not connected).' };
    }
    if (!/^[1-9]\d*$/.test(productId)) throw new BadRequestException('A connected store requires a positive WooCommerce product ID');
    // Return the upstream failure immediately. A background/full catalog
    // restore must not make the delete request hang behind the proxy.
    const data = await this.productWriteRequest(params, `products/${productId}?force=false`, 'DELETE');
    // The local catalog was updated before the WooCommerce call. Do not wait
    // for a full catalog sync here: it can be slow and causes the local proxy
    // to return 504 after the delete itself has already succeeded.
    return { success: true, merchant_id: store.merchant_id, store_id: store.id, data, synced: false,
      message: 'Product deleted successfully.' };
  }

  @Post('pos/auth/catalog/products')
  @Public()
  @UseGuards(PosEmployeeCatalogGuard)
  @UseInterceptors(productImageUpload)
  createPosStoreProduct(
    @Body() input: Record<string, unknown>,
    @Req() request: { headers?: Record<string, unknown>; user?: { id?: string; merchantId?: string; storeId?: string; role?: string } },
    @UploadedFile() image?: ProductImageUpload,
  ) {
    return this.mutateStoreProduct(
      request.user?.merchantId || '',
      request.user?.storeId || '',
      input,
      request,
      image,
      undefined,
      true,
    );
  }

  @Put('pos/auth/catalog/products/:productId')
  @Public()
  @UseGuards(PosEmployeeCatalogGuard)
  @UseInterceptors(productImageUpload)
  updatePosStoreProduct(
    @Param('productId') productId: string,
    @Body() input: Record<string, unknown>,
    @Req() request: { headers?: Record<string, unknown>; user?: { id?: string; merchantId?: string; storeId?: string; role?: string } },
    @UploadedFile() image?: ProductImageUpload,
  ) {
    return this.mutateStoreProduct(
      request.user?.merchantId || '',
      request.user?.storeId || '',
      input,
      request,
      image,
      productId,
      true,
    );
  }

  @Delete('pos/auth/catalog/products/:productId')
  @Public()
  @UseGuards(PosEmployeeCatalogGuard)
  async deletePosStoreProduct(
    @Param('productId') productId: string,
    @Req() request: { user?: { id?: string; merchantId?: string; storeId?: string; role?: string } },
  ) {
    if (!/^(?:[1-9]\d*|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(productId)) {
      throw new BadRequestException('productId must be a positive WooCommerce product ID or a catalog UUID');
    }
    const store = await this.resolveCatalogStore(
      request.user?.merchantId || '',
      request.user?.storeId || '',
      request.user,
    );
    const params = await this.optionalCatalogParams(store.id);
    await this.merchantRepository.removeStoreProductFromCatalog(store.id, productId);
    await this.merchantRepository.deleteLocalCatalogProduct(store.id, productId);
    if (!params) {
      return {
        success: true, merchant_id: store.merchant_id, store_id: store.id,
        data: { id: productId }, synced: true, source: 'local',
        message: 'Product deleted from the local PCH catalog (WordPress is not connected).',
      };
    }
    if (!/^[1-9]\d*$/.test(productId)) throw new BadRequestException('A connected store requires a positive WooCommerce product ID');
    let data: unknown;
    try {
      data = await this.productWriteRequest(params, `products/${productId}?force=false`, 'DELETE');
    } catch (error) {
      throw error;
    }
    return {
      success: true,
      merchant_id: store.merchant_id,
      store_id: store.id,
      data,
      synced: false,
      message: 'Product deleted successfully.',
    };
  }

  private async productWriteRequest(params: { wordpressUrl: string; wordpressJwt: string }, path: string, method: string, body?: unknown) {
    let response: Response;
    try {
      response = await fetch(params.wordpressUrl.replace(/\/+$/, '') + '/wp-json/wc/v3/' + path, {
        method, headers: { Authorization: 'Bearer ' + params.wordpressJwt, 'Content-Type': 'application/json', Accept: 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30000),
      });
    } catch { throw new BadRequestException('Could not confirm the WordPress product operation. Check the product before retrying.'); }
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) throw new BadRequestException({ message: data?.message || 'WordPress product operation failed', upstreamStatus: response.status });
    return data;
  }

  private async mutateStoreProduct(merchantId: string, storeId: string, input: Record<string, unknown>,
    request: { headers?: Record<string, unknown>; user?: { id?: string; merchantId?: string; storeId?: string; role?: string } }, image?: ProductImageUpload, productId?: string, pchOnly = false) {
    if (productId !== undefined && !/^(?:[1-9]\d*|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(productId)) {
      throw new BadRequestException('productId must be a positive product ID or a PCH catalog UUID');
    }
    const store = await this.resolveCatalogStore(merchantId, storeId, request.user);
    const params = pchOnly ? null : await this.optionalCatalogParams(store.id);
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BadRequestException('Provide a product JSON object');
    input = this.prepareProductInput(input, request);
    if (pchOnly) input = this.normalizeProductInput(input);
    // No usable WordPress connection: persist the product in the local PCH catalog
    // using the same product pipeline as the connector product APIs.
    if (!params) {
      if (pchOnly) input = await this.resolvePchProductTaxonomies(store.id, input);
      return this.mutateLocalProduct(store, input, image, request.user?.id, productId);
    }
    if (productId !== undefined && !/^[1-9]\d*$/.test(productId)) {
      throw new BadRequestException('A connected store requires a positive WooCommerce product ID');
    }
    input = this.normalizeProductInput(input);
    if (input.images !== undefined && !Array.isArray(input.images)) throw new BadRequestException('images must be an array');
    if ((!productId || input.name !== undefined) && (typeof input.name !== 'string' || !input.name.trim())) throw new BadRequestException('name is required');
    if (input.type !== undefined && !['simple', 'variable'].includes(String(input.type))) throw new BadRequestException('type must be simple or variable');
    const allowed = ['name','description','short_description','type','status','regular_price','sale_price','sku','weight',
      'sold_individually','reviews_allowed','tax_status','tax_class','categories','tags','images','attributes',
      'default_attributes','manage_stock','stock_quantity','stock_status','backorders','dimensions','virtual','downloadable',
      'catalog_visibility','featured','purchase_note','menu_order','variations','slug','global_unique_id','meta_data',
      'downloads','download_limit','download_expiry','external_url','button_text','shipping_class','shipping_class_id',
      'date_on_sale_from','date_on_sale_to','date_on_sale_from_gmt','date_on_sale_to_gmt','upsell_ids','cross_sell_ids',
      'grouped_products','brands','parent_id','post_password','low_stock_amount','is_veg','is_combo',
      'customs_commodity_code','customs_country_of_origin','customs_description'];
    if (Object.keys(input).some(key => !allowed.includes(key))) throw new BadRequestException('Unsupported product field');
    if (productId) {
      if (!Object.keys(input).length && !image) throw new BadRequestException('Provide at least one field or image to update');
      const existing = await this.productWriteRequest(params, `products/${productId}`, 'GET');
      if (input.variations !== undefined && Array.isArray(input.variations)) {
        input = { ...input, type: input.type ?? existing.type, attributes: input.attributes ?? existing.attributes };
        const entries: any[] = [];
        const ids = new Set<number>();
        for (const entry of input.variations as any[]) {
          if (entry?.id === undefined) { entries.push(entry); continue; }
          if (!Number.isSafeInteger(entry.id) || entry.id <= 0 || ids.has(entry.id)) throw new BadRequestException('Variation IDs must be positive and unique');
          ids.add(entry.id);
          const current = await this.productWriteRequest(params, `products/${productId}/variations/${entry.id}`, 'GET');
          entries.push({ regular_price: current.regular_price, sale_price: current.sale_price, manage_stock: current.manage_stock,
            stock_quantity: current.stock_quantity, stock_status: current.stock_status, attributes: current.attributes.map((a: any) => ({ id: a.id, option: a.option })), ...entry });
        }
        input.variations = entries;
      }
    }
    const selections = await this.validateProductSelections(params, input);
    const variationPayloads = this.prepareProductVariations(input, selections, Boolean(productId));
    input = { ...input };
    delete input.variations;
    if (image) {
      const extension = image.mimetype === 'image/png' ? 'png' : image.mimetype === 'image/webp' ? 'webp' : 'jpg';
      let mediaResponse: Response;
      try {
        mediaResponse = await fetch(params.wordpressUrl.replace(/\/+$/, '') + '/wp-json/wp/v2/media', {
          method: 'POST', headers: { Authorization: 'Bearer ' + params.wordpressJwt, 'Content-Type': image.mimetype,
            'Content-Disposition': `attachment; filename="product-${randomBytes(12).toString('hex')}.${extension}"`, Accept: 'application/json' },
          body: new Blob([new Uint8Array(image.buffer)], { type: image.mimetype }), signal: AbortSignal.timeout(30000),
        });
      } catch { throw new BadRequestException('Could not upload the product image to WordPress'); }
      const media = await mediaResponse.json().catch(() => null);
      if (!mediaResponse.ok || !Number.isSafeInteger(media?.id) || media.id <= 0) {
        throw new BadRequestException({ message: media?.message || 'WordPress image upload failed', upstreamStatus: mediaResponse.status });
      }
      input = { ...input, images: [{ id: media.id }, ...(input.images as unknown[] ?? [])] };
    }
    let response: Response;
    try {
      response = await fetch(params.wordpressUrl.replace(/\/+$/, '') + '/wp-json/wc/v3/products' + (productId ? '/' + productId : ''), {
        method: productId ? 'PUT' : 'POST', headers: { Authorization: 'Bearer ' + params.wordpressJwt, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(input), signal: AbortSignal.timeout(30000),
      });
    } catch {
      throw new BadRequestException('Could not confirm product save with WordPress. Check the store catalog before retrying to avoid duplicates.');
    }
    let data = await response.json();
    if (!response.ok) throw new BadRequestException({ message: data?.message || 'WordPress product creation failed', upstreamStatus: response.status });
    const variations: any[] = [];
    const variationErrors: { index: number; message: string }[] = [];
    // WooCommerce variation writes are independent. Send small batches in parallel
    // so a product with several variants does not pay one network round trip per variant.
    for (let offset = 0; offset < variationPayloads.length && !variationErrors.length; offset += 5) {
      const batch = variationPayloads.slice(offset, offset + 5);
      const results = await Promise.all(batch.map(async (payload, batchIndex) => {
        const index = offset + batchIndex;
        try {
          const { id: variationId, ...variationBody } = payload;
          const variationResponse = await fetch(params.wordpressUrl.replace(/\/+$/, '') + `/wp-json/wc/v3/products/${data.id}/variations` + (variationId ? '/' + variationId : ''), {
            method: variationId ? 'PUT' : 'POST', headers: { Authorization: 'Bearer ' + params.wordpressJwt, 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify(variationBody), signal: AbortSignal.timeout(30000),
          });
          const variation = await variationResponse.json();
          return variationResponse.ok && variation?.id
            ? { index, variation }
            : { index, error: variation?.message || 'Variation creation failed' };
        } catch {
          return { index, error: 'Could not confirm variation creation. Check WooCommerce before retrying.' };
        }
      }));
      for (const result of results) {
        if ('variation' in result && result.variation) variations.push(result.variation);
        else if ('error' in result && result.error) variationErrors.push({ index: result.index, message: result.error });
      }
    }
    if (variationPayloads.length) {
      const variationIds = new Set<number>(
        (Array.isArray(data.variations) ? data.variations : [])
          .map((value: unknown) => Number(typeof value === 'object' && value !== null ? (value as any).id : value))
          .filter((id: number) => Number.isSafeInteger(id) && id > 0),
      );
      for (const variation of variations) {
        if (Number.isSafeInteger(variation?.id) && variation.id > 0) variationIds.add(variation.id);
      }
      data = { ...data, variations: [...variationIds] };
    }
    let localSaved = false;
    try {
      await this.merchantRepository.upsertStoreProductRecords(store.id, [data, ...variations]);
      localSaved = true;
    } catch { localSaved = false; }
    const synced = localSaved;
    return { success: variationErrors.length === 0, merchant_id: store.merchant_id, store_id: store.id, data, selections, synced, local_saved: localSaved,
      ...(variationPayloads.length ? { variations, variation_errors: variationErrors, requested_variation_count: variationPayloads.length } : {}),
      ...(variationErrors.length ? { message: 'Parent product was saved, but variation changes are incomplete. Do not repeat parent creation. Check the returned IDs and variation_errors.' }
        : !localSaved ? { message: 'Product was saved in WordPress but could not be saved to the local product catalog. Do not repeat product creation; refresh the catalog and check for the saved product.' }
        : synced ? {} : { message: 'Product was saved in WordPress but could not be saved to the local product catalog. Do not repeat product creation; refresh the catalog and check for the saved product.' }) };
  }

  /** Resolves the live WordPress connection, or null when the store is not connected. */
  private async optionalCatalogParams(storeId: string) {
    const connector = await this.merchantRepository.getWebsiteConnection(storeId);
    if (connector?.status !== 'CONNECTED' || !connector.wordpressUrl || !connector.encryptedJwt) return null;
    try {
      return {
        storeId,
        wordpressUrl: connector.wordpressUrl,
        wordpressJwt: this.decryptConnectorSecret(connector.encryptedJwt),
      };
    } catch {
      return null;
    }
  }

  /** Unwraps multipart form fields and coerces the boolean/integer fields. */
  private prepareProductInput(
    input: Record<string, unknown>,
    request: { headers?: Record<string, unknown> },
  ): Record<string, unknown> {
    if (!String(request.headers?.['content-type'] ?? '').toLowerCase().startsWith('multipart/form-data')) return input;
    if (input.product !== undefined) {
      if (Object.keys(input).length !== 1) throw new BadRequestException('Send product JSON or individual form fields, not both');
      try { input = JSON.parse(String(input.product)); } catch { throw new BadRequestException('product must contain valid JSON'); }
      if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BadRequestException('product must be a JSON object');
      return input;
    }
    const parsed = { ...input };
    for (const key of ['categories','tags','images','attributes','default_attributes','dimensions','variations']) {
      if (typeof parsed[key] === 'string') {
        try { parsed[key] = JSON.parse(parsed[key] as string); } catch { throw new BadRequestException(`${key} must contain valid JSON`); }
      }
    }
    for (const key of ['sold_individually','reviews_allowed','manage_stock','virtual','downloadable','featured']) {
      if (parsed[key] === undefined) continue;
      if (parsed[key] !== 'true' && parsed[key] !== 'false') throw new BadRequestException(`${key} must be true or false`);
      parsed[key] = parsed[key] === 'true';
    }
    for (const key of ['stock_quantity','menu_order']) {
      if (parsed[key] === undefined) continue;
      if (!/^-?\d+$/.test(String(parsed[key])) || !Number.isSafeInteger(Number(parsed[key]))) throw new BadRequestException(`${key} must be an integer`);
      parsed[key] = Number(parsed[key]);
    }
    return parsed;
  }

  /**
   * Saves a product to the local PCH catalog when the store has no usable
   * WordPress connection. Reuses the exact same product pipeline (validation,
   * persistence and WooCommerce-shaped response) as the connector product APIs
   * under /connector/api/v1/stores/:storeId/products.
   */
  private async mutateLocalProduct(
    store: { id: string; merchant_id: string },
    input: Record<string, unknown>,
    image: ProductImageUpload | undefined,
    actorId: string | undefined,
    productId?: string,
  ) {
    let body: Record<string, unknown> = { ...input };
    if (image) {
      const extension = image.mimetype === 'image/png' ? 'png' : image.mimetype === 'image/webp' ? 'webp' : 'jpg';
      const dataUrl = `data:${image.mimetype};base64,${image.buffer.toString('base64')}`;
      body = {
        ...body,
        images: [
          { src: dataUrl, name: `product.${extension}` },
          ...(Array.isArray(body.images) ? body.images as unknown[] : []),
        ],
      };
    }
    const createdBy = actorId ?? store.merchant_id;
    if (productId !== undefined) {
      const row = await this.merchantRepository.findLocalCatalogProduct(store.id, productId);
      if (!row) throw new NotFoundException(`Product '${productId}' was not found in the local catalog`);
      if (!Object.keys(body).length) throw new BadRequestException('Provide at least one field or image to update');
      const dto = await this.validateProductDto(UpdateProductDto, body);
      const data = await this.productService.update(store.id, row.rowId, dto, createdBy);
      return {
        success: true,
        merchant_id: store.merchant_id,
        store_id: store.id,
        data,
        selections: {},
        synced: true,
        local_saved: true,
        source: 'local',
        message: 'Product updated in the local PCH catalog (WordPress is not connected).',
      };
    }
    const dto = await this.validateProductDto(CreateProductDto, body);
    const data = await this.productService.create(store.id, dto, createdBy);
    return {
      success: true,
      merchant_id: store.merchant_id,
      store_id: store.id,
      data,
      selections: {},
      synced: true,
      local_saved: true,
      source: 'local',
      message: 'Product created in the local PCH catalog (WordPress is not connected).',
    };
  }

  /** Resolves POS category names or IDs to this store's PCH category UUIDs. */
  private async resolvePchProductTaxonomies(
    storeId: string,
    input: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (input.categories === undefined) return input;
    if (!Array.isArray(input.categories)) {
      throw new BadRequestException('categories must be an array');
    }
    const db = this.merchantRepository.requireDataSource();
    const rows = await db.query(
      `SELECT id::text AS id, name, slug FROM public.store_product_categories
        WHERE store_id = $1::uuid AND COALESCE(is_deleted, false) = false`,
      [storeId],
    );
    const categories = input.categories.map((item: any) => {
      const value = typeof item === 'string' ? item.trim() : String(item?.id ?? item?.name ?? '').trim();
      const found = rows.find((row: any) =>
        String(row.id).toLowerCase() === value.toLowerCase() ||
        String(row.name ?? '').trim().toLowerCase() === value.toLowerCase() ||
        String(row.slug ?? '').trim().toLowerCase() === value.toLowerCase(),
      );
      if (!found) {
        throw new BadRequestException(`Category '${value}' does not exist in this store's PCH catalog`);
      }
      return { ...(item && typeof item === 'object' && !Array.isArray(item) ? item : {}), id: found.id };
    });
    const resolved: Record<string, unknown> = { ...input, categories };
    if (input.tags !== undefined) {
      if (!Array.isArray(input.tags)) throw new BadRequestException('tags must be an array');
      const tags = await db.query(
        `SELECT id::text AS id, name, slug FROM public.store_product_tags
          WHERE store_id = $1::uuid AND COALESCE(is_deleted, false) = false`,
        [storeId],
      );
      resolved.tags = input.tags.map((item: any) => {
        const value = typeof item === 'string' ? item.trim() : String(item?.id ?? item?.name ?? '').trim();
        const found = tags.find((row: any) =>
          String(row.id).toLowerCase() === value.toLowerCase() ||
          String(row.name ?? '').trim().toLowerCase() === value.toLowerCase() ||
          String(row.slug ?? '').trim().toLowerCase() === value.toLowerCase(),
        );
        if (!found) throw new BadRequestException(`Tag '${value}' does not exist in this store's PCH catalog`);
        return { ...(item && typeof item === 'object' && !Array.isArray(item) ? item : {}), id: found.id };
      });
    }
    return resolved;
  }

  /** Applies the connector API's DTO validation and whitelisting to a raw body. */
  private async validateProductDto<T>(
    metatype: new () => T,
    body: Record<string, unknown>,
  ): Promise<T> {
    return new ValidationPipe({ expectedType: metatype, transform: true, whitelist: true })
      .transform(body, { type: 'body', metatype: metatype as any }) as Promise<T>;
  }

  private prepareProductVariations(input: Record<string, unknown>, selections: Record<string, any>, updating = false): Record<string, unknown>[] {
    if (input.variations === undefined) return [];
    if (input.type !== 'variable') throw new BadRequestException('variations requires type variable');
    if (!Array.isArray(input.variations) || !input.variations.length || input.variations.length > 100) throw new BadRequestException('variations must contain between 1 and 100 entries');
    const parentAttributes = (input.attributes as any[] ?? []).filter(attribute => attribute.variation === true);
    if (!parentAttributes.length) throw new BadRequestException('Set variation=true on the parent attributes');
    const combinations = new Set<string>();
    return input.variations.map((variation: any, index: number) => {
      const fail = (message: string): never => { throw new BadRequestException(`variations[${index}]: ${message}`); };
      if (!variation || typeof variation !== 'object' || Array.isArray(variation)) return fail('must be an object');
      const allowed = ['regular_price','sale_price','sku','manage_stock','stock_quantity','stock_status','backorders','attributes','weight','dimensions','description','status','image','tax_class','tax_status','useParentTax','useParentSku','useParentImage','meta_data','virtual','downloadable', ...(updating ? ['id'] : [])];
      if (Object.keys(variation).some(key => !allowed.includes(key))) return fail('unsupported variation field');
      for (const field of ['regular_price','sale_price']) {
        if (field === 'sale_price' && (variation[field] === undefined || variation[field] === '')) continue;
        if (typeof variation[field] !== 'string' || !/^\d+(\.\d+)?$/.test(variation[field]) || !Number.isFinite(Number(variation[field]))) return fail(`${field} must be a non-negative price string`);
      }
      if (variation.sale_price && Number(variation.sale_price) > Number(variation.regular_price)) return fail('sale_price must not exceed regular_price');
      if (variation.manage_stock !== undefined && typeof variation.manage_stock !== 'boolean') return fail('manage_stock must be boolean');
      if (variation.manage_stock === true && (!Number.isSafeInteger(variation.stock_quantity) || variation.stock_quantity < 0)) return fail('stock_quantity must be a non-negative integer when manage_stock is true');
      if (variation.stock_status !== undefined && !['instock','outofstock','onbackorder'].includes(variation.stock_status)) return fail('invalid stock_status');
      if (!Array.isArray(variation.attributes) || variation.attributes.length !== parentAttributes.length) return fail('select one term for every parent variation attribute');
      const seen = new Set<number>();
      const attributes = variation.attributes.map((attribute: any) => {
        if (!attribute || !parentAttributes.some(parent => parent.id === attribute.id) || seen.has(attribute.id)) return fail('invalid or repeated attribute id');
        seen.add(attribute.id);
        const terms = selections.attributes?.find((selected: any) => selected.id === attribute.id)?.terms ?? [];
        if (attribute.term_id !== undefined && attribute.option !== undefined) return fail('send term_id or option, not both');
        const term = terms.find((item: any) => attribute.term_id !== undefined ? item.id === attribute.term_id : item.name === attribute.option || item.slug === attribute.option);
        if (!term) return fail('term must be selected on the parent attribute');
        return { id: attribute.id, option: term.name };
      });
      const combination = JSON.stringify([...attributes].sort((a,b) => a.id-b.id));
      if (combinations.has(combination)) return fail('duplicate attribute combination');
      combinations.add(combination);
      return { ...variation, attributes, ...(variation.manage_stock !== true && variation.stock_status === undefined ? { stock_status: 'instock' } : {}) };
    });
  }

  @Get('merchants/:merchantId/stores/:storeId/catalog/product-options')
  @RequireAuth()
  async getProductOptions(@Param('merchantId') merchantId: string, @Param('storeId') storeId: string,
    @Req() request: { user?: { id?: string; merchantId?: string; storeId?: string; role?: string } }) {
    const store = await this.resolveCatalogStore(merchantId, storeId, request.user);
    return this.productOptionsService.getForStore(store.merchant_id, store.id);
  }

  private async productOptionCollection(params: { wordpressUrl: string; wordpressJwt: string }, path: string): Promise<any[]> {
    return this.productOptionsService.collect(params, path);
  }

  private async validateProductSelections(params: { wordpressUrl: string; wordpressJwt: string }, input: Record<string, unknown>) {
    const selections: Record<string, any> = {};
    for (const key of ['categories', 'tags'] as const) {
      if (input[key] === undefined) continue;
      if (!Array.isArray(input[key])) throw new BadRequestException(`${key} must be an array`);
      const options = (input[key] as any[]).length
        ? await this.productOptionCollection(params, 'products/' + key)
        : [];
      const resolved = (input[key] as any[]).map((item) => {
        const rawId = typeof item === 'number' ? item : item?.id;
        if (Number.isSafeInteger(Number(rawId)) && Number(rawId) > 0) {
          return options.find((option) => Number(option.id) === Number(rawId));
        }
        const label = typeof item === 'string'
          ? item.trim().toLowerCase()
          : String(item?.name ?? item?.slug ?? '').trim().toLowerCase();
        return options.find((option) =>
          String(option.name ?? '').trim().toLowerCase() === label ||
          String(option.slug ?? '').trim().toLowerCase() === label,
        );
      });
      if (resolved.some((option) => !option)) {
        throw new BadRequestException(`${key} contains an option that does not exist in this connected store`);
      }
      const unique = [...new Map(resolved.map((option) => [Number(option.id), option])).values()];
      input[key] = unique.map((option) => ({ id: Number(option.id) }));
      selections[key] = unique;
    }
    if (input.tax_class !== undefined) {
      const taxLabel = typeof input.tax_class === 'object' && input.tax_class !== null
        ? String((input.tax_class as any).slug ?? (input.tax_class as any).name ?? '')
        : String(input.tax_class);
      const classes = [{ name: 'Standard', slug: '' }, ...(await this.productOptionCollection(params, 'taxes/classes'))];
      const selected = classes.find(item =>
        item.slug.toLowerCase() === taxLabel.trim().toLowerCase() ||
        item.name.toLowerCase() === taxLabel.trim().toLowerCase(),
      );
      if (!selected) throw new BadRequestException('tax_class does not exist in this connected store; use a tax class name or slug from product-options.');
      input.tax_class = selected.slug;
      selections.tax_class = selected;
    }
    if (Array.isArray(input.variations)) {
      for (const variation of input.variations as any[]) {
        if (variation?.tax_class === undefined) continue;
        const taxLabel = typeof variation.tax_class === 'object' && variation.tax_class !== null
          ? String(variation.tax_class.slug ?? variation.tax_class.name ?? '')
          : String(variation.tax_class);
        const classes = [{ name: 'Standard', slug: '' }, ...(await this.productOptionCollection(params, 'taxes/classes'))];
        const selected = classes.find(item =>
          item.slug.toLowerCase() === taxLabel.trim().toLowerCase() ||
          item.name.toLowerCase() === taxLabel.trim().toLowerCase(),
        );
        if (!selected) throw new BadRequestException('A variation tax_class does not exist in this connected store');
        variation.tax_class = selected.slug;
      }
    }
    if (input.attributes !== undefined) {
      if (!Array.isArray(input.attributes)) throw new BadRequestException('attributes must be an array');
      const attributes = input.attributes as any[];
      const options = attributes.length ? await this.productOptionCollection(params, 'products/attributes') : [];
      selections.attributes = [];
      for (const attribute of attributes) {
        if (!attribute || typeof attribute !== 'object' || Array.isArray(attribute)) throw new BadRequestException('Each attribute must be an object');
        const definition = options.find(option => option.id === attribute.id);
        if (!definition) throw new BadRequestException('Attribute id does not exist in this connected store');
        const terms = await this.productOptionCollection(params, `products/attributes/${definition.id}/terms`);
        let selected: any[];
        if (attribute.term_ids !== undefined) {
          if (attribute.options !== undefined) throw new BadRequestException('Send attribute term_ids or options, not both');
          if (!Array.isArray(attribute.term_ids)) throw new BadRequestException('term_ids must be an array');
          selected = attribute.term_ids.map((id: unknown) => terms.find(term => term.id === id));
        } else {
          if (!Array.isArray(attribute.options)) throw new BadRequestException('Attribute options or term_ids are required');
          selected = attribute.options.map((name: unknown) => terms.find(term => term.name === name || term.slug === name));
        }
        if (selected.some(term => !term)) throw new BadRequestException(`One or more terms do not exist for attribute ${definition.name}`);
        attribute.options = [...new Set(selected.map(term => term.name))];
        delete attribute.term_ids;
        selections.attributes.push({ id: definition.id, name: definition.name, terms: selected });
      }
    }
    return selections;
  }

  private normalizeProductInput(input: Record<string, unknown>): Record<string, unknown> {
    const normalized: Record<string, any> = { ...input };
    const moveAlias = (target: string, aliases: string[]) => {
      if (normalized[target] === undefined) {
        const alias = aliases.find((key) => normalized[key] !== undefined);
        if (alias) normalized[target] = normalized[alias];
      }
      for (const alias of aliases) delete normalized[alias];
    };
    const normalizePricesAndStock = (record: Record<string, any>) => {
      if (record.regular_price === undefined) {
        record.regular_price = record.regularPrice ?? record.price;
      }
      if (record.sale_price === undefined) record.sale_price = record.salePrice;
      if (record.stock_quantity === undefined) {
        record.stock_quantity = record.stockQuantity ?? record.stock ?? record.quantity;
      }
      if (record.stock_status === undefined) record.stock_status = record.stockStatus;
      for (const alias of ['regularPrice', 'price', 'salePrice', 'stockQuantity', 'stock', 'quantity', 'stockStatus']) {
        delete record[alias];
      }
      for (const key of ['regular_price', 'sale_price']) {
        if (typeof record[key] === 'number' && Number.isFinite(record[key])) {
          record[key] = String(record[key]);
        }
      }
      if (record.sku !== undefined && record.sku !== null) record.sku = String(record.sku).trim();
      if (record.stock_quantity !== undefined && record.stock_quantity !== null && record.stock_quantity !== '') {
        const quantity = Number(record.stock_quantity);
        if (!Number.isSafeInteger(quantity) || quantity < 0) {
          throw new BadRequestException('stock_quantity must be a non-negative integer');
        }
        record.stock_quantity = quantity;
        if (record.manage_stock === undefined) record.manage_stock = true;
      } else {
        delete record.stock_quantity;
      }
      if (record.manage_stock === 'true') record.manage_stock = true;
      if (record.manage_stock === 'false') record.manage_stock = false;
    };

    moveAlias('type', ['productType']);
    moveAlias('tax_class', ['taxClass']);
    moveAlias('tax_status', ['taxStatus']);
    if (normalized.tax !== undefined) {
      const tax = normalized.tax;
      if (normalized.tax_class === undefined && normalized.tax_status === undefined) {
        const label = typeof tax === 'object' && tax !== null
          ? String(tax.slug ?? tax.name ?? '')
          : String(tax);
        if (['taxable', 'shipping', 'none'].includes(label.toLowerCase())) {
          normalized.tax_status = label.toLowerCase();
        } else {
          normalized.tax_class = tax;
        }
      }
      delete normalized.tax;
    }

    const categoryValues = [normalized.category, normalized.subcategory, normalized.sub_category]
      .filter((value) => value !== undefined && value !== null && value !== '');
    if (categoryValues.length) {
      const existing = normalized.categories === undefined
        ? []
        : Array.isArray(normalized.categories) ? normalized.categories : [normalized.categories];
      normalized.categories = [...existing, ...categoryValues.flatMap((value) => Array.isArray(value) ? value : [value])];
    }
    for (const alias of ['category', 'subcategory', 'sub_category']) delete normalized[alias];
    if (normalized.categories !== undefined && !Array.isArray(normalized.categories)) {
      normalized.categories = [normalized.categories];
    }
    if (normalized.tags !== undefined && !Array.isArray(normalized.tags)) normalized.tags = [normalized.tags];
    if (normalized.tag !== undefined) {
      const existing = normalized.tags === undefined ? [] : normalized.tags;
      normalized.tags = [...existing, ...(Array.isArray(normalized.tag) ? normalized.tag : [normalized.tag])];
      delete normalized.tag;
    }

    normalizePricesAndStock(normalized);
    if (Array.isArray(normalized.variations)) {
      normalized.variations = normalized.variations.map((variation: any) => {
        if (!variation || typeof variation !== 'object' || Array.isArray(variation)) return variation;
        const normalizedVariation = { ...variation };
        if (normalizedVariation.regular_price === undefined) {
          normalizedVariation.regular_price = normalizedVariation.regularPrice ?? normalizedVariation.price;
        }
        if (normalizedVariation.sale_price === undefined) normalizedVariation.sale_price = normalizedVariation.salePrice;
        if (normalizedVariation.stock_quantity === undefined) {
          normalizedVariation.stock_quantity = normalizedVariation.stockQuantity ?? normalizedVariation.stock ?? normalizedVariation.quantity;
        }
        if (normalizedVariation.stock_status === undefined) normalizedVariation.stock_status = normalizedVariation.stockStatus;
        if (normalizedVariation.tax_class === undefined) normalizedVariation.tax_class = normalizedVariation.taxClass ?? normalizedVariation.tax;
        for (const alias of ['regularPrice', 'price', 'salePrice', 'stockQuantity', 'stock', 'quantity', 'stockStatus', 'taxClass', 'tax']) {
          delete normalizedVariation[alias];
        }
        normalizePricesAndStock(normalizedVariation);
        return normalizedVariation;
      });
    }
    return normalized;
  }

  private async productCatalogConnection(merchantId: string, storeId: string,
    actor?: { id?: string; accountType?: string; merchantId?: string; storeId?: string; role?: string }) {
    const store = await this.resolveCatalogStore(merchantId, storeId, actor);
    const connector = await this.merchantRepository.getWebsiteConnection(store.id);
    if (connector?.status !== 'CONNECTED' || !connector.wordpressUrl || !connector.encryptedJwt) throw new BadRequestException('Connect and validate the WordPress site first');
    const params = { storeId: store.id, wordpressUrl: connector.wordpressUrl, wordpressJwt: this.decryptConnectorSecret(connector.encryptedJwt) };
    return { store, params };
  }

  /** Validates the merchant/store/session for a catalog operation. */
  private async resolveCatalogStore(merchantId: string, storeId: string,
    actor?: { id?: string; accountType?: string; merchantId?: string; storeId?: string; role?: string }) {

    if (!actor?.id) throw new ForbiddenException('Authentication is required');
    const db = this.merchantRepository.requireDataSource();
    const [store] = await db.query(
      `SELECT s.id::text AS id, m.id::text AS merchant_id FROM public.stores s
       JOIN public.merchants m ON m.id::text=s.merchant_id::text
       WHERE s.id::text=$1 AND m.id::text=$2 AND COALESCE(s.is_deleted,false)=false
         AND COALESCE(m.is_deleted,false)=false AND m.status='ACTIVE'`, [storeId, merchantId],
    );
    if (!store) throw new NotFoundException('Store not found for this merchant');
    if ((actor.merchantId && actor.merchantId !== store.merchant_id) || (actor.storeId && actor.storeId !== store.id)) {
      throw new ForbiddenException('Store does not match the authenticated session');
    }
    const ownMerchantSession = actor.accountType === 'merchant' && actor.merchantId === store.merchant_id;
    if (!ownMerchantSession && actor.role !== 'OWNER' && actor.role !== 'POS_EMPLOYEE') {
      const [owner] = await db.query(
        `SELECT u.id FROM public.users u JOIN public.merchants m ON m.id::text=$2
         WHERE u.id::text=$1 AND u.status='ACTIVE' AND lower(u.email)=lower(m.email)
           AND (u.merchant_id::text=m.id::text OR u.merchant_id::text=m.merchant_code OR NULLIF(u.merchant_id::text,'') IS NULL)`,
        [actor.id, store.merchant_id],
      );
      if (!owner || actor.merchantId !== store.merchant_id) throw new ForbiddenException('Merchant access is required');
    }
    return store;
  }

  @Post('stores/:storeId/catalog/:taxonomy')
  @RequireAuth()
  createCatalogTerm(@Param('storeId') storeId: string, @Param('taxonomy') taxonomy: string, @Body() body: Record<string, unknown>, @Req() request: { user?: { id?: string; merchantId?: string; storeId?: string; role?: string } }) {
    return this.mutateCatalogTerm('POST', storeId, taxonomy, undefined, body, request.user);
  }

  @Put('stores/:storeId/catalog/:taxonomy/:termId')
  @RequireAuth()
  updateCatalogTerm(@Param('storeId') storeId: string, @Param('taxonomy') taxonomy: string, @Param('termId') termId: string, @Body() body: Record<string, unknown>, @Req() request: { user?: { id?: string; merchantId?: string; storeId?: string; role?: string } }) {
    return this.mutateCatalogTerm('PUT', storeId, taxonomy, termId, body, request.user);
  }

  @Delete('stores/:storeId/catalog/:taxonomy/:termId')
  @RequireAuth()
  deleteCatalogTerm(@Param('storeId') storeId: string, @Param('taxonomy') taxonomy: string, @Param('termId') termId: string, @Req() request: { user?: { id?: string; merchantId?: string; storeId?: string; role?: string } }) {
    return this.mutateCatalogTerm('DELETE', storeId, taxonomy, termId, {}, request.user);
  }

  private async mutateCatalogTerm(method: 'POST' | 'PUT' | 'DELETE', storeId: string, taxonomy: string, termId: string | undefined, input: Record<string, unknown>, actor?: { id?: string; merchantId?: string; storeId?: string; role?: string; accountType?: string }) {
    if (!['categories', 'tags'].includes(taxonomy)) throw new NotFoundException('Catalog taxonomy must be categories or tags');
    if (method !== 'POST' && (!termId || !/^[1-9]\d*$/.test(termId))) throw new BadRequestException('termId must be a positive WooCommerce ID');
    if (!actor?.id) throw new ForbiddenException('Authentication is required');
    const [store] = await this.merchantRepository.requireDataSource().query(
      `SELECT s.id::text AS id,m.id::text AS merchant_id FROM public.stores s
       JOIN public.merchants m ON m.id::text=s.merchant_id::text
       WHERE (s.id::text=$1 OR s.store_code=$1) AND COALESCE(s.is_deleted,false)=false
         AND COALESCE(m.is_deleted,false)=false AND m.status='ACTIVE'`, [storeId],
    );
    if (!store) throw new NotFoundException('Store not found');
    if (actor.merchantId && actor.merchantId !== store.merchant_id) throw new ForbiddenException('Store does not belong to the authenticated merchant');
    if (actor.storeId && actor.storeId !== store.id) throw new ForbiddenException('Store does not belong to the authenticated merchant');
    const merchantIdentity = actor.id === store.merchant_id && actor.merchantId === store.merchant_id
      && (actor.accountType === undefined || actor.accountType === 'merchant');
    if (actor.role !== 'OWNER' && !merchantIdentity) {
      const [owner] = await this.merchantRepository.requireDataSource().query(
        `SELECT u.id FROM public.users u JOIN public.merchants m ON m.id::text=$2
         WHERE u.id::text=$1 AND u.status='ACTIVE' AND lower(u.email)=lower(m.email)
           AND (u.merchant_id::text=m.id::text OR u.merchant_id::text=m.merchant_code OR NULLIF(u.merchant_id::text,'') IS NULL)`, [actor.id, store.merchant_id],
      );
      if (!owner || actor.merchantId !== store.merchant_id) throw new ForbiddenException('Store does not belong to the authenticated merchant');
    }
    const allowed = taxonomy === 'categories' ? ['name','slug','description','parent','display','image','menu_order'] : ['name','slug','description'];
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new BadRequestException('Provide a JSON object');
    if (Object.keys(input).some(key => !allowed.includes(key))) throw new BadRequestException('Unsupported category or tag field');
    if (method === 'POST' && (typeof input.name !== 'string' || !input.name.trim())) throw new BadRequestException('name is required');
    for (const key of ['name','slug','description','display']) {
      if (input[key] !== undefined && (typeof input[key] !== 'string' || (key === 'name' && !String(input[key]).trim()))) throw new BadRequestException(key + ' must be a string');
    }
    for (const key of ['parent','menu_order']) {
      if (input[key] !== undefined && (!Number.isSafeInteger(input[key]) || Number(input[key]) < 0)) throw new BadRequestException(key + ' must be a non-negative integer');
    }
    if (method === 'PUT' && !Object.keys(input).length) throw new BadRequestException('Supply at least one field to update');
    const connector = await this.merchantRepository.getWebsiteConnection(store.id);
    if (connector?.status !== 'CONNECTED' || !connector.wordpressUrl || !connector.encryptedJwt) throw new BadRequestException('Connect and validate the WordPress site first');
    const params = { storeId: store.id, wordpressUrl: connector.wordpressUrl, wordpressJwt: this.decryptConnectorSecret(connector.encryptedJwt) };
    const suffix = termId ? '/' + termId : '';
    const response = await fetch(params.wordpressUrl.replace(/\/+$/, '') + '/wp-json/wc/v3/products/' + taxonomy + suffix + (method === 'DELETE' ? '?force=true' : ''), {
      method, headers: { Authorization: 'Bearer ' + params.wordpressJwt, 'Content-Type': 'application/json' },
      ...(method !== 'DELETE' ? { body: JSON.stringify(input) } : {}), signal: AbortSignal.timeout(30000),
    });
    const data = await response.json();
    if (!response.ok) throw new BadRequestException({ message: data?.message || 'WordPress category/tag operation failed', upstreamStatus: response.status });
    let synced = true;
    try {
      if (taxonomy === 'categories') await this.merchantRepository.syncStoreCategoriesFromWordPress({ ...params, includeAll: true });
      else await this.merchantRepository.syncStoreTagsFromWordPress(params);
    } catch {
      synced = false;
    }
    return { success: true, storeId: store.id, taxonomy, data, synced, ...(synced ? {} : { message: 'WordPress change succeeded; refresh the PCH catalog using its sync API. Do not repeat the create operation.' }) };
  }

  @Get('stores/:storeId/catalog/products/sku/:sku')
  async getStoreProductBySku(
    @Param('storeId') storeId: string,
    @Param('sku') sku: string,
  ) {
    const store = await this.merchantRepository.getStoreById(storeId);
    if (!store) throw new NotFoundException(`Store '${storeId}' not found`);
    return this.merchantRepository.findStoreProductBySku(store.id, sku);
  }

  @Get('stores/:storeId/catalog/products/:sku')
  getStoreProduct(
    @Param('storeId') storeId: string,
    @Param('sku') sku: string,
  ) {
    return this.getStoreProductBySku(storeId, sku);
  }

  @Get('stores/:storeId/catalog')
  async getStoreCatalog(@Param('storeId') storeId: string) {
    const store = await this.merchantRepository.getStoreById(storeId);
    if (!store) throw new NotFoundException(`Store '${storeId}' not found`);
    const catalog = await this.merchantRepository.getStoreCatalog(storeId);
    return {
      success: true,
      storeId: store.id,
      merchantId: store.merchantId,
      categoryCount: catalog.categories.length,
      productCount: catalog.products.length,
      categories: catalog.categories,
      categoriesWithTax: catalog.categoriesWithTax,
      products: catalog.products,
    };
  }

  @Get('store/:storeId/store-categories')
  @RequireAuth()
  async getSavedStoreCategories(
    @Param('storeId') storeId: string,
    @Req() request: { user?: { merchantId?: string; storeId?: string; role?: string; accountType?: string } },
  ) {
    const store = await this.merchantRepository.getStoreById(storeId);
    if (!store) throw new NotFoundException(`Store '${storeId}' not found`);
    const actor = request.user;
    const tokenStoreId = String(actor?.storeId ?? '').trim().toLowerCase();
    const tokenMerchantId = String(actor?.merchantId ?? '').trim();
    const role = String(actor?.role ?? '').trim().toUpperCase();
    const isPlatformAdmin = ['OWNER', 'ADMIN', 'SUPER_ADMIN'].includes(role);

    if (!isPlatformAdmin) {
      if (!tokenMerchantId || !(await this.merchantRepository.storeMatchesMerchant(store, tokenMerchantId))) {
        throw new ForbiddenException('Login token is not valid for this merchant and store');
      }
      if (tokenStoreId) {
        const allowedStoreIds = [store.id, store.storeCode]
          .filter((value): value is string => Boolean(value?.trim()))
          .map((value) => value.trim().toLowerCase());
        if (!allowedStoreIds.includes(tokenStoreId)) {
          throw new ForbiddenException('Login token is not valid for this store');
        }
      } else if (actor?.accountType !== 'merchant') {
        throw new ForbiddenException('Login token is not valid for this store');
      }
    }
    const payload = await this.merchantRepository.getStoreCategoriesByStoreId(store.id);
    return payload;
  }

  @Get('store/:storeId/store-categories/:categoryId/sub-categories')
  async getStoreSubCategories(
    @Param('storeId') storeId: string,
    @Param('categoryId') categoryId: string,
  ) {
    if (!/^([1-9]\d*|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.test(categoryId)) {
      throw new BadRequestException('categoryId must be a UUID or legacy numeric ID');
    }
    const store = await this.merchantRepository.getStoreById(storeId);
    if (!store) throw new NotFoundException(`Store '${storeId}' not found`);
    return this.merchantRepository.getStoreSubCategoriesByStoreId(store.id, categoryId);
  }

  @Get('stores/:storeId/catalog/get-categories-with-tax')
  async getCategoriesWithTax(@Param('storeId') storeId: string) {
    const store = await this.merchantRepository.getStoreById(storeId);
    if (!store) throw new NotFoundException(`Store '${storeId}' not found`);
    return this.merchantRepository.getStoreCategoriesWithTax(store.id);
  }

  @Get('stores/:storeId/catalog/taxonomies')
  async getStoreCatalogTaxonomies(@Param('storeId') storeId: string) {
    const store = await this.merchantRepository.getStoreById(storeId);
    if (!store) throw new NotFoundException(`Store '${storeId}' not found`);
    return {
      success: true,
      storeId: store.id,
      merchantId: store.merchantId,
      ...(await this.merchantRepository.getStoreCatalogTaxonomiesByStoreId(store.id)),
    };
  }

  @Get('store/:storeId/products/search')
  async searchStoreProducts(
    @Param('storeId') storeId: string,
    @Query('search') search?: string,
  ) {
    const store = await this.merchantRepository.getStoreById(storeId);
    if (!store) throw new NotFoundException(`Store '${storeId}' not found`);
    return this.merchantRepository.searchStoreProducts(store.id, search ?? '');
  }


  @Get('store/:storeId/products')
  @RequireAuth()
  async getStoreCustomProducts(
    @Param('storeId') storeId: string,
    @Query('custom_products') customProducts?: string,
    @Req() request?: { user?: { merchantId?: string; storeId?: string } },
  ) {
    if (customProducts !== 'true') {
      throw new BadRequestException('custom_products=true is required');
    }
    const store = await this.merchantRepository.getStoreById(storeId);
    if (!store) throw new NotFoundException(`Store '${storeId}' not found`);
    const actor = request?.user;
    const tokenStoreId = String(actor?.storeId ?? '').trim().toLowerCase();
    const allowedStoreIds = [store.id, store.storeCode]
      .filter((value): value is string => Boolean(value?.trim()))
      .map((value) => value.trim().toLowerCase());
    if (!tokenStoreId || !allowedStoreIds.includes(tokenStoreId)) {
      throw new ForbiddenException('Login token is not valid for this store');
    }
    if (!actor?.merchantId || !(await this.merchantRepository.storeMatchesMerchant(store, actor.merchantId))) {
      throw new ForbiddenException('Login token is not valid for this merchant and store');
    }
    return this.merchantRepository.getStoreCustomProducts(store.id);
  }

  @Get('store/:storeId/products/:productId/variations')
  @RequireAuth()
  async getStoreProductVariations(
    @Param('storeId') storeId: string,
    @Param('productId') productId: string,
    @Req() request: { user?: { merchantId?: string; storeId?: string } },
  ) {
    const store = await this.merchantRepository.getStoreById(storeId);
    if (!store) throw new NotFoundException(`Store '${storeId}' not found`);
    const actor = request.user;
    const tokenStoreId = String(actor?.storeId ?? '').trim().toLowerCase();
    const allowedStoreIds = [store.id, store.storeCode]
      .filter((value): value is string => Boolean(value?.trim()))
      .map((value) => value.trim().toLowerCase());
    if (!tokenStoreId || !allowedStoreIds.includes(tokenStoreId)) {
      throw new ForbiddenException('Login token is not valid for this store');
    }
    if (!actor?.merchantId || !(await this.merchantRepository.storeMatchesMerchant(store, actor.merchantId))) {
      throw new ForbiddenException('Login token is not valid for this merchant and store');
    }
    const variations = await this.merchantRepository.getStoreProductVariations(store.id, productId);
    if (!Array.isArray(variations) || variations.length === 0) return variations;

    return variations.map((variation) => {
      if (!variation || typeof variation !== 'object' || Array.isArray(variation)) return variation;
      const record = variation as Record<string, unknown>;
      const existingImages = Array.isArray(record.images) ? record.images : [];
      const image = record.image ?? existingImages[0] ?? null;
      const images = image === null
        ? []
        : [image && typeof image === 'object' ? image : { src: image }];
      return {
        ...record,
        image,
        images,
      };
    });
  }

  @Get('store/:storeId/store-categories/:categoryId/products')
  @RequireAuth()
  async getStoreProductsByCategory(
    @Param('storeId') storeId: string,
    @Param('categoryId') categoryId: string,
    @Req() request: { user?: { merchantId?: string; storeId?: string } },
  ) {
    const store = await this.merchantRepository.getStoreById(storeId);
    if (!store) throw new NotFoundException(`Store '${storeId}' not found`);
    const actor = request.user;
    const tokenStoreId = String(actor?.storeId ?? '').trim().toLowerCase();
    const allowedStoreIds = [store.id, store.storeCode]
      .filter((value): value is string => Boolean(value?.trim()))
      .map((value) => value.trim().toLowerCase());
    if (!tokenStoreId || !allowedStoreIds.includes(tokenStoreId)) {
      throw new ForbiddenException('Login token is not valid for this store');
    }
    if (!actor?.merchantId || !(await this.merchantRepository.storeMatchesMerchant(store, actor.merchantId))) {
      throw new ForbiddenException('Login token is not valid for this merchant and store');
    }
    return this.merchantRepository.getStoreProductsByCategoryId(store.id, categoryId);
  }

  private async dynamicPricingStore(storeId: string, request: { user?: { merchantId?: string; storeId?: string; accountType?: string; role?: string } }) {
    const store = await this.merchantRepository.getStoreById(storeId);
    if (!store) throw new NotFoundException('Store not found');
    const actor = request.user;
    if (!actor) throw new ForbiddenException('Store access denied');
    if (actor.accountType === 'merchant' || actor.accountType === 'employee' || actor.merchantId) {
      if (!actor.merchantId || !(await this.merchantRepository.storeMatchesMerchant(store, actor.merchantId))) {
        throw new ForbiddenException('Store access denied');
      }
      if (actor.storeId && actor.storeId !== store.id && actor.storeId !== store.storeCode) {
        throw new ForbiddenException('Store access denied');
      }
    } else if (!['OWNER', 'ADMIN', 'SUPER_ADMIN'].includes(String(actor.role || '').toUpperCase())) {
      throw new ForbiddenException('Store access denied');
    }
    return store;
  }

  @Get('store/:storeId/dynamic-pricing')
  @RequireAuth()
  async listDynamicPricing(@Param('storeId') storeId: string, @Req() request: { user?: { merchantId?: string; storeId?: string } }) {
    await this.dynamicPricingStore(storeId, request);
    return this.merchantRepository.listDynamicPricing(storeId);
  }

  @Get('store/:storeId/dynamic-pricing/products')
  @RequireAuth()
  async searchDynamicPricingProducts(@Param('storeId') storeId: string, @Query('search') search: string, @Req() request: { user?: { merchantId?: string; storeId?: string } }) {
    await this.dynamicPricingStore(storeId, request);
    return this.merchantRepository.searchDynamicPricingProducts(storeId, search ?? '');
  }

  @Get('store/:storeId/dynamic-pricing/:id')
  @RequireAuth()
  async getDynamicPricing(@Param('storeId') storeId: string, @Param('id') id: string, @Req() request: { user?: { merchantId?: string; storeId?: string } }) {
    await this.dynamicPricingStore(storeId, request);
    const record = await this.merchantRepository.getDynamicPricing(storeId, id);
    if (!record) throw new NotFoundException('Dynamic pricing setup not found');
    return record;
  }

  @Post('store/:storeId/dynamic-pricing')
  @RequireAuth()
  async createDynamicPricing(@Param('storeId') storeId: string, @Body() body: { category_id?: string; product_id?: string; json_data?: unknown }, @Req() request: { user?: { id?: string; merchantId?: string; storeId?: string } }) {
    await this.dynamicPricingStore(storeId, request);
    return this.merchantRepository.saveDynamicPricing(storeId, null, body, request.user?.id);
  }

  @Put('store/:storeId/dynamic-pricing/:id')
  @RequireAuth()
  async updateDynamicPricing(@Param('storeId') storeId: string, @Param('id') id: string, @Body() body: { category_id?: string; product_id?: string; json_data?: unknown }, @Req() request: { user?: { id?: string; merchantId?: string; storeId?: string } }) {
    await this.dynamicPricingStore(storeId, request);
    return this.merchantRepository.saveDynamicPricing(storeId, id, body, request.user?.id);
  }

  @Delete('store/:storeId/dynamic-pricing/:id')
  @RequireAuth()
  async removeDynamicPricing(@Param('storeId') storeId: string, @Param('id') id: string, @Req() request: { user?: { id?: string; merchantId?: string; storeId?: string } }) {
    await this.dynamicPricingStore(storeId, request);
    return this.merchantRepository.deleteDynamicPricing(storeId, id, request.user?.id);
  }

  @Patch('store/:storeId/dynamic-pricing/:id/status')
  @RequireAuth()
  async setDynamicPricingStatus(@Param('storeId') storeId: string, @Param('id') id: string, @Body() body: { active?: boolean }, @Req() request: { user?: { id?: string; merchantId?: string; storeId?: string } }) {
    await this.dynamicPricingStore(storeId, request);
    if (typeof body?.active !== 'boolean') throw new BadRequestException('active must be a boolean');
    return this.merchantRepository.setDynamicPricingStatus(storeId, id, body.active, request.user?.id);
  }

  @Get('stores/:storeId/configuration')
  async getStoreConfiguration(@Param('storeId') storeId: string) {
    const store = await this.merchantRepository.getStoreById(storeId);
    if (!store) throw new NotFoundException(`Store '${storeId}' not found`);
    const connection = await this.merchantRepository.getWebsiteConnection(storeId);
    return {
      success: true,
      store,
      websiteConnection: this.toPublicConnector(connection),
    };
  }

  // --- Standard CRUD ---
  @Post(['stores', 'merchants/:merchantId/stores'])
  async createStore(
    @Body(new ValidationPipe({ transform: true, whitelist: true, expectedType: CreateStoreDto })) body: CreateStoreDto,
    @Req() request: { headers?: { 'x-pch-web-console'?: string }; user?: { id?: string; accountType?: string; merchantId?: string } },
    @Param('merchantId') merchantId?: string,
  ) {
    const bodyMerchantId = body.merchant_id || body.merchantId;
    if (merchantId && bodyMerchantId && merchantId !== bodyMerchantId) {
      throw new BadRequestException('Merchant ID in the URL must match the request body');
    }
    const scoped = request.user?.accountType === 'merchant' || request.user?.accountType === 'employee';
    const sessionMerchantId = scoped ? request.user?.merchantId : undefined;
    if (scoped && !sessionMerchantId) throw new ForbiddenException('Merchant scope is required');
    if (scoped && merchantId && (await this.merchantRepository.resolveMerchantUuid(merchantId)) !== sessionMerchantId) {
      throw new ForbiddenException('You can only manage your own stores');
    }
    if (scoped && bodyMerchantId && (await this.merchantRepository.resolveMerchantUuid(bodyMerchantId)) !== sessionMerchantId) {
      throw new ForbiddenException('You can only manage your own stores');
    }
    const ownerId = sessionMerchantId || merchantId || bodyMerchantId;
    if (!ownerId) throw new BadRequestException('merchant_id is required');
    const { merchant } = await this.merchantRepository.getMerchantById(ownerId);
    if (!merchant) throw new NotFoundException(`Merchant '${ownerId}' not found`);
    const storeKey = body.store_code || body.store_id || body.storeId;
    if (storeKey && await this.merchantRepository.getStoreById(storeKey)) {
      throw new ConflictException(`Store ID '${storeKey}' already exists. Choose a different Store ID.`);
    }
    const fields = { ...this.storeCreationFields(body, merchant.country), createdBy: request.user?.id ?? null };
    if (!fields.storeName) throw new BadRequestException('name is required');
    const store = await this.merchantRepository.createStore(ownerId, fields);
    await this.merchantRepository.saveStoreFeaturesAndRolePermissions(store, body.features || [], body.role_permissions || []);
    const employees = await this.attachStoreEmployees(ownerId, store.id, body.employees);
    await this.syncOrderOutStore(ownerId, store.id);
    return { success: true, store: this.toStoreResponse(store), ...(employees ? { employees, count: employees.length } : {}) };
  }

  private toStoreResponse(store: Record<string, any>) {
    const url = store.storeWebsiteUrl ?? null;
    const email = store.storeEmail ?? null;
    return {
      ...store,
      store_code: store.storeCode,
      store_name: store.storeName,
      name: store.storeName,
      store_email: email,
      email,
      storeEmail: email,
      store_website_url: url,
      url,
      storeWebsiteUrl: url,
    };
  }

  private storeCreationFields(body: CreateStoreDto, country?: string) {
    const timezones: Record<string, string> = {
      Kolkata: 'Asia/Kolkata', 'Central Time (CT)': 'America/Chicago',
      'Eastern Time (ET)': 'America/New_York', 'Pacific Time (PT)': 'America/Los_Angeles',
    };
    const storeKey = body.store_code || body.store_id || body.storeId;
    const storeType = body.store_type_id || body.storeTypeId || body.type;
    const street = String(body.address_line1 || body.address || '').trim();
    return {
      id: storeKey,
      storeCode: storeKey,
      storeName: String(body.name || body.store_name || body.storeName || '').trim(),
      storeTypeId: storeType,
      storeType: storeType?.trim(),
      phone: body.phone?.trim() || '',
      email: (body.store_email || body.email)?.trim(),
      storeEmail: (body.store_email || body.email)?.trim(),
      baseUrl: (body.store_website_url || body.url)?.trim(),
      storeWebsiteUrl: (body.store_website_url || body.url)?.trim(),
      currency: body.currency,
      status: body.status,
      timezone: timezones[body.timezone || ''] || body.timezone || 'UTC',
      activationPin: body.activation_pin || body.activationPin,
      operationalStatus: body.operational_status,
      onboardingSetup: storeSetup(body),
      addressLine1: street || undefined,
      addressLine2: body.address_line2 || body.addressLine2,
      postalCode: body.postal_code || body.zip,
      city: body.city,
      state: body.state,
      country: body.country || country,
      address: {
        street,
        addressLine2: body.address_line2 || body.addressLine2,
        city: String(body.city || '').trim(),
        state: String(body.state || '').trim(),
        zipCode: String(body.postal_code || body.zip || '').trim(),
        country: body.country || country || '',
      },
    };
  }

  @Post('merchants/:merchantId/stores/bulk')
  async createStoresBatch(@Param('merchantId') merchantId: string,
    @Body(new ValidationPipe({ transform: true, whitelist: true, expectedType: CreateStoresDto })) body: CreateStoresDto, @Req() request: { user?: { id?: string } }) {
    if (body.stores.some(s => {
      const owner = s.merchant_id || s.merchantId;
      return Boolean(owner) && owner !== merchantId;
    })) {
      throw new BadRequestException('All stores must belong to the merchant in the URL');
    }
    const { merchant } = await this.merchantRepository.getMerchantById(merchantId);
    if (!merchant) throw new NotFoundException('Merchant not found');
    const stores = await this.merchantRepository.createStoresBatch(merchantId,
      body.stores.map(s => ({ ...this.storeCreationFields(s, merchant.country), createdBy: request.user?.id ?? null })));
    for (const [index, store] of stores.entries()) {
      await this.attachStoreEmployees(merchantId, store.id, body.stores[index].employees);
      await this.syncOrderOutStore(merchantId, store.id);
    }
    return { success: true, count: stores.length, stores };
  }

  @Get(['stores', 'merchants/:merchantId/stores'])
  async listStores(@Param('merchantId') merchantId?: string, @Req() request?: { headers?: { 'x-pch-web-console'?: string }; user?: { accountType?: string; merchantId?: string } }) {
    const scoped = isWebConsoleRequest(request) && (request?.user?.accountType === 'merchant' || request?.user?.accountType === 'employee');
    const consoleMerchant = scoped ? request?.user?.merchantId : undefined;
    if (scoped && !consoleMerchant) throw new ForbiddenException('Merchant scope is required');
    const requestedMerchant = consoleMerchant ? (merchantId || consoleMerchant) : merchantId;
    const resolvedMerchantId = !requestedMerchant
      ? undefined
      : consoleMerchant
        ? await this.merchantRepository.resolveMerchantUuid(requestedMerchant)
        : await this.merchantRepository.resolveMerchantId(requestedMerchant);
    if (requestedMerchant && !resolvedMerchantId) throw new NotFoundException('Merchant not found');
    const [stores, merchants] = await Promise.all([
      this.merchantRepository.listStores(resolvedMerchantId || undefined),
      this.merchantRepository.getAllMerchants(),
    ]);
    const names = new Map<string, string>();
    for (const merchant of merchants) {
      const label = merchant.businessName || merchant.merchantId || merchant.id;
      names.set(merchant.id, label);
      if (merchant.merchantId) names.set(merchant.merchantId, label);
    }
    if (resolvedMerchantId && !names.has(resolvedMerchantId)) {
      if (consoleMerchant) names.set(resolvedMerchantId, resolvedMerchantId);
      else throw new NotFoundException('Merchant not found');
    }
    // Listing deliberately excludes activation PINs and channel credentials.
    const rows = stores.map(s => ({
      ...this.toStoreResponse(s),
      id: s.id, storeCode: s.storeCode, merchantId: s.merchantId, merchantName: names.get(s.merchantId) || s.merchantId,
      storeName: s.storeName, storeType: s.storeTypeId,
      address: [s.addressLine1, s.addressLine2, s.city, s.state, s.postalCode, s.country].filter(Boolean).join(', '),
      city: s.city, state: s.state,
      status: s.status, currency: s.currency, timezone: s.timezone,
      createdAt: s.createdAt, updatedAt: s.updatedAt,
      deviceCount: null, lastSyncAt: null,
    }));
    return { success: true, count: rows.length, stores: rows };
  }

  @Get('merchants/:merchantId/stores/:storeId/role-permissions')
  async listStoreRolePermissions(@Param('merchantId') merchantId: string, @Param('storeId') storeId: string) {
    const rolePermissions = await this.merchantRepository.listStoreWizardRolePermissions(merchantId, storeId);
    return { success: true, count: rolePermissions.length, rolePermissions };
  }

  @Get('merchants/:merchantId/stores/:storeId/employees')
  async listStoreEmployees(@Param('merchantId') merchantId: string, @Param('storeId') storeId: string) {
    const employees = await this.merchantRepository.listStoreEmployees(merchantId, storeId);
    return { success: true, count: employees.length, employees };
  }

  @Get('merchants/:merchantId/stores/:storeId/attendance-all')
  @RequireAuth()
  async getStoreAttendance(
    @Param('merchantId') merchantId: string,
    @Param('storeId') storeId: string,
    @Query('date') date: string | undefined,
    @Req() request: StoreLayoutRequest,
  ) {
    const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
    if (!uuid.test(merchantId) || !uuid.test(storeId)) {
      throw new BadRequestException('merchantId and storeId must be UUIDs');
    }
    const scope = storeLayoutScope(request, { merchantId, storeId });
    const store = await requireRestaurantStore(this.merchantRepository.requireDataSource(), scope.storeId, scope.merchantId);
    return this.merchantRepository.listStoreAttendance(store, date);
  }

  @Get('merchants/:merchantId/stores/:storeId/employees/assignment-screen')
  async getStoreEmployeeAssignmentScreen(
    @Param('merchantId') merchantId: string,
    @Param('storeId') storeId: string,
  ) {
    const employees = await this.merchantRepository.listStoreEmployees(merchantId, storeId);
    return { success: true, count: employees.length, employees };
  }

  @Put('merchants/:merchantId/stores/:storeId/employees')
  async saveStoreEmployees(
    @Param('merchantId') merchantId: string,
    @Param('storeId') storeId: string,
    @Body(new ValidationPipe({ transform: true, whitelist: true, expectedType: SaveStoreEmployeesDto })) body: SaveStoreEmployeesDto,
  ) {
    await this.merchantRepository.saveStoreEmployees(merchantId, storeId, body.employees || []);
    const employees = await this.merchantRepository.listStoreEmployees(merchantId, storeId);
    await this.syncStoreEmployeePhotos(employees);
    return { success: true, count: employees.length, employees };
  }

  @Put('merchants/:merchantId/stores/:storeId/employees/:employeeId/login-pin')
  @Patch('merchants/:merchantId/stores/:storeId/employees/:employeeId/login-pin')
  async assignStoreEmployeeLoginPin(
    @Param('merchantId') merchantId: string,
    @Param('storeId') storeId: string,
    @Param('employeeId') employeeId: string,
    @Body(new ValidationPipe({ transform: true, whitelist: true, expectedType: AssignStoreEmployeeLoginPinDto })) body: AssignStoreEmployeeLoginPinDto,
  ) {
    const employee = await this.merchantRepository.assignStoreEmployeeLoginPin(merchantId, storeId, employeeId, body.loginPin);
    await this.syncStoreEmployeePhotos(await this.merchantRepository.listStoreEmployees(merchantId, storeId));
    return { success: true, message: 'Employee login PIN assigned', employee };
  }

  @Patch('merchants/:merchantId/stores/:storeId/employees/:employeeId')
  async updateStoreEmployeeAssignment(
    @Param('merchantId') merchantId: string,
    @Param('storeId') storeId: string,
    @Param('employeeId') employeeId: string,
    @Body(new ValidationPipe({ transform: true, whitelist: true, expectedType: UpdateStoreEmployeeAssignmentDto })) body: UpdateStoreEmployeeAssignmentDto,
  ) {
    if (body.role_template_id === undefined && body.login_pin === undefined)
      throw new BadRequestException('Provide role_template_id, login_pin, or both');
    const employee = await this.merchantRepository.updateStoreEmployeeAssignment(
      merchantId,
      storeId,
      employeeId,
      body,
    );
    await this.syncStoreEmployeePhotos(await this.merchantRepository.listStoreEmployees(merchantId, storeId));
    return { success: true, message: 'Employee store assignment updated', employee };
  }

  @Get(['stores/:storeId', 'merchants/:merchantId/stores/:storeId'])
  async getStore(@Param('storeId') storeId: string, @Param('merchantId') merchantId?: string,
    @Req() request?: { headers?: { 'x-pch-web-console'?: string }; user?: { accountType?: string; merchantId?: string } }) {
    const store = await this.merchantRepository.getStoreById(storeId);
    if (!store || (merchantId && !(await this.merchantRepository.storeMatchesMerchant(store, merchantId)))) throw new NotFoundException(`Store '${storeId}' not found`);
    if (isWebConsoleRequest(request) && (request?.user?.accountType === 'merchant' || request?.user?.accountType === 'employee') &&
        (!request.user.merchantId || store.merchantId !== request.user.merchantId)) {
      throw new NotFoundException(`Store '${storeId}' not found`);
    }
    const connection = await this.merchantRepository.getWebsiteConnection(storeId);
    const setup = store.onboardingSetup || {};
    let rolePermissions: Array<Record<string, unknown>> = Array.isArray(setup.role_permissions) ? setup.role_permissions : [];
    try {
      const rows = await this.merchantRepository.listStoreWizardRolePermissions(store.merchantId, store.id);
      if (rows.length) rolePermissions = this.groupWizardRolePermissions(rows);
    } catch {
      rolePermissions = Array.isArray(setup.role_permissions) ? setup.role_permissions : [];
    }
    return {
      success: true,
      store: {
        ...this.toStoreResponse(store),
        hours: Array.isArray(setup.hours) ? setup.hours : [],
        features: Array.isArray(setup.features) ? setup.features : [],
        role_permissions: rolePermissions,
      },
      websiteConnection: this.toPublicConnector(connection),
    };
  }

  private groupWizardRolePermissions(rows: Array<Record<string, unknown>>) {
    const actions = ['View', 'Create', 'Edit', 'Delete'];
    const roles = new Map<string, { roleTemplateId: string | null; name: string; permissions: Record<string, Record<string, boolean>> }>();
    for (const row of rows) {
      const roleTemplateId = row.roleTemplateId ? String(row.roleTemplateId) : '';
      const name = String(row.roleName || '');
      const key = roleTemplateId || name;
      if (!key) continue;
      if (!roles.has(key)) roles.set(key, { roleTemplateId: roleTemplateId || null, name, permissions: {} });
      const action = String(row.permissionAction || '');
      const featureName = String(row.featureName || '');
      if (!featureName || !actions.includes(action)) continue;
      const role = roles.get(key)!;
      if (!role.permissions[featureName]) role.permissions[featureName] = { View: false, Create: false, Edit: false, Delete: false };
      const allowed = row.allowed;
      role.permissions[featureName][action] = allowed === true || allowed === 'true' || allowed === 't';
    }
    return [...roles.values()];
  }

  @Put(['stores/:storeId', 'merchants/:merchantId/stores/:storeId'])
  async updateStore(@Param('storeId') storeId: string, @Body(new ValidationPipe({ transform: true, whitelist: true, expectedType: UpdateStoreDto })) body: UpdateStoreDto,
    @Param('merchantId') merchantId?: string, @Req() request?: { headers?: { 'x-pch-web-console'?: string }; user?: { accountType?: string; merchantId?: string } }) {
    const existing = await this.merchantRepository.getStoreById(storeId);
    if (!existing || (merchantId && !(await this.merchantRepository.storeMatchesMerchant(existing, merchantId)))) {
      throw new NotFoundException(`Store '${storeId}' not found`);
    }
    if (isWebConsoleRequest(request) && (request?.user?.accountType === 'merchant' || request?.user?.accountType === 'employee') &&
        (!request.user.merchantId || existing.merchantId !== request.user.merchantId)) {
      throw new NotFoundException(`Store '${storeId}' not found`);
    }
    const requestedMerchant = body.merchant_id || body.merchantId;
    const requestedStore = body.store_code || body.storeId;
    if (requestedMerchant && !(await this.merchantRepository.storeMatchesMerchant(existing, requestedMerchant))) {
      throw new BadRequestException('Merchant and store ID cannot be changed');
    }
    if (
      requestedStore &&
      requestedStore !== storeId &&
      requestedStore !== existing.id &&
      requestedStore !== existing.storeCode
    ) {
      throw new BadRequestException('Merchant and store ID cannot be changed');
    }
    const storeType = body.store_type_id || body.type;
    const street = body.address_line1 || body.address;
    const store = await this.merchantRepository.updateStore(storeId, {
      storeName: (body.name || body.store_name || body.storeName || existing.storeName).trim(),
      storeTypeId: storeType ? await this.merchantRepository.resolveStoreTypeId({ storeTypeId: storeType, storeType }) : existing.storeTypeId,
      phone: body.phone?.trim() ?? existing.phone,
      storeEmail: body.store_email === undefined && body.email === undefined
        ? existing.storeEmail
        : ((body.store_email || body.email || '').trim().toLowerCase() || null),
      storeWebsiteUrl: (body.store_website_url ?? body.url)?.trim() ?? existing.storeWebsiteUrl,
      currency: body.currency ?? existing.currency,
      ...(body.status !== undefined ? { status: body.status } : {}),
      timezone: body.timezone ?? existing.timezone,
      activationPin: body.activation_pin ?? existing.activationPin,
      operationalStatus: body.operational_status ?? existing.operationalStatus,
      onboardingSetup: storeSetup(body, existing.onboardingSetup),
      addressLine1: street?.trim() ?? existing.addressLine1,
      addressLine2: (body.address_line2 || body.addressLine2)?.trim() ?? existing.addressLine2,
      city: body.city?.trim() ?? existing.city,
      state: body.state?.trim() ?? existing.state,
      postalCode: (body.postal_code || body.zip)?.trim() ?? existing.postalCode,
      country: body.country ?? existing.country,
    });
    if (!store) throw new NotFoundException(`Store '${storeId}' not found`);
    await this.merchantRepository.saveStoreFeaturesAndRolePermissions(
      store,
      body.features,
      body.role_permissions,
    );
    const employees = await this.attachStoreEmployees(body.merchantId || merchantId, store.id, body.employees);
    await this.syncOrderOutStore(store.merchantId, store.id);
    const setup = store.onboardingSetup || {};
    let rolePermissions: Array<Record<string, unknown>> = body.role_permissions ??
      (Array.isArray(setup.role_permissions) ? setup.role_permissions : []);
    if (body.role_permissions === undefined) {
      try {
        const rows = await this.merchantRepository.listStoreWizardRolePermissions(store.merchantId, store.id);
        if (rows.length) rolePermissions = this.groupWizardRolePermissions(rows);
      } catch {
        // The saved onboardingSetup remains the fallback for older schemas.
      }
    }
    return {
      success: true,
      store: {
        ...this.toStoreResponse(store),
        features: Array.isArray(setup.features) ? setup.features : [],
        role_permissions: rolePermissions,
      },
      ...(employees ? { employees, count: employees.length } : {}),
    };
  }

  @Delete(['stores/:storeId', 'merchants/:merchantId/stores/:storeId'])
  async deleteStore(@Param('storeId') storeId: string, @Param('merchantId') merchantId?: string,
    @Req() request?: { headers?: { 'x-pch-web-console'?: string }; user?: { accountType?: string; merchantId?: string } }) {
    const existing = await this.merchantRepository.getStoreById(storeId);
    if (!existing || (merchantId && !(await this.merchantRepository.storeMatchesMerchant(existing, merchantId)))) {
      throw new NotFoundException(`Store '${storeId}' not found`);
    }
    if (isWebConsoleRequest(request) && (request?.user?.accountType === 'merchant' || request?.user?.accountType === 'employee') &&
        (!request.user.merchantId || existing.merchantId !== request.user.merchantId)) {
      throw new NotFoundException(`Store '${storeId}' not found`);
    }
    const deleted = await this.merchantRepository.deleteStore(storeId);
    if (!deleted) throw new NotFoundException(`Store '${storeId}' not found`);
    return {
      success: true,
      message: `Store '${storeId}' deleted successfully`,
      storeId,
      deletedAt: deleted.deletedAt,
      isDeleted: deleted.isDeleted,
    };
  }

  async getAllMerchants() {
    const list = await this.merchantRepository.getAllMerchants();
    const [stores, subscriptions] = await Promise.all([this.merchantRepository.listStores(), this.merchantRepository.listSubscriptions()]);
    const merchants = list.map(merchant => ({ ...merchant,
      storeCount: stores.filter(store => store.merchantId === merchant.merchantId || store.merchantId === merchant.id || store.merchantUuid === merchant.id).length,
      subscription: subscriptions.find(subscription => subscription.merchantId === merchant.id) || null,
    }));
    return { success: true, count: merchants.length, merchants };
  }

  async getMerchantById(@Param('id') id: string) {
    const result = await this.merchantRepository.getMerchantById(id);
    if (!result.merchant) {
      throw new NotFoundException(`Merchant with ID '${id}' not found`);
    }
    return { success: true, ...result };
  }

  private toPublicConnector(connection: WebsiteConnectionEntity | null) {
    if (!connection) {
      return {
        status: 'NOT_CONNECTED' as const,
        provider: 'WORDPRESS',
        wordpressUrl: '',
        wordpressJwtConfigured: false,
      };
    }
    return {
      status: connection.status,
      provider: connection.provider,
      wordpressUrl: connection.wordpressUrl,
      wordpressJwtConfigured: Boolean(connection.encryptedJwt),
      lastTestedAt: connection.lastTestedAt,
      lastTestMessage: connection.lastTestMessage,
      updatedAt: connection.updatedAt,
    };
  }

  private requireOwnerRole(role?: string): void {
    if (process.env.SKIP_AUTH === 'true') return;
    if (role !== 'OWNER') throw new ForbiddenException('Only owners may manage website connectors');
  }

  private async assertWebsiteConnectorAccess(
    store: { merchantId: string }, request: ConnectorRequest,
  ): Promise<void> {
    if (isWebConsoleRequest(request) && request.user?.accountType === 'merchant') {
      if (!request.user.merchantId ||
          !(await this.merchantRepository.storeMatchesMerchant(store, request.user.merchantId))) {
        throw new ForbiddenException('You can only manage connections for your own stores');
      }
      return;
    }
    this.requireOwnerRole(request.user?.role);
  }

  private async pingWordPress(wordpressUrl: string, wordpressJwt: string): Promise<{ ok: boolean; message: string }> {
    const headers = { Accept: 'application/json', Authorization: `Bearer ${wordpressJwt}` };
    const baseUrl = wordpressUrl.replace(/\/+$/, '');
    try {
      const response = await fetch(`${baseUrl}/wp-json/wp/v2/users/me`, {
        headers,
        signal: AbortSignal.timeout(10000),
      });
      if (response.ok) return { ok: true, message: 'WordPress JWT verified successfully.' };
      // WooCommerce bearer tokens may be valid for the REST API while lacking
      // permission to use WordPress's users/me endpoint. Validate them against
      // the same WooCommerce Coupons API used by the coupon integration.
      const wooResponse = await fetch(`${baseUrl}/wp-json/wc/v3/coupons?per_page=1`, {
        headers,
        signal: AbortSignal.timeout(10000),
      });
      if (wooResponse.ok) return { ok: true, message: 'WooCommerce bearer token verified successfully.' };
      const categoryResponse = await fetch(`${baseUrl}/wp-json/pinaka-pos/v1/categories/get-categories-with-tax`, {
        headers,
        signal: AbortSignal.timeout(10000),
      });
      if (categoryResponse.ok) return { ok: true, message: 'WordPress category API token verified successfully.' };
      return {
        ok: false,
        message: `WordPress JWT check returned HTTP ${response.status}; WooCommerce Coupons API check returned HTTP ${wooResponse.status}; category API check returned HTTP ${categoryResponse.status}. Check the site URL and token permissions.`,
      };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, message: `Could not verify the WordPress or WooCommerce token: ${message}` };
    }
  }

  private validateWordPressUrl(value?: string): string {
    if (!value?.trim()) throw new BadRequestException('wordpressUrl is required');
    try {
      const url = new URL(value.trim());
      if (url.protocol !== 'https:') throw new Error('not https');
      return url.toString().replace(/\/$/, '');
    } catch {
      throw new BadRequestException('wordpressUrl must be a valid HTTPS URL');
    }
  }

  private connectorEncryptionKey(): Buffer {
    const keyValue = process.env.STORE_CONFIG_ENCRYPTION_KEY;
    const key = keyValue
      ? Buffer.from(keyValue, 'base64')
      : createHash('sha256').update(process.env.AUTH_JWT_SECRET || 'pdh-local-development-secret-change-me').digest();
    if (key.length !== 32) {
      throw new InternalServerErrorException('STORE_CONFIG_ENCRYPTION_KEY must be a base64-encoded 32-byte key');
    }
    return key;
  }

  private encryptConnectorSecret(value: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.connectorEncryptionKey(), iv);
    const ciphertext = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return `v1:${iv.toString('base64url')}:${ciphertext.toString('base64url')}:${cipher.getAuthTag().toString('base64url')}`;
  }

  private decryptConnectorSecret(value: string): string {
    const [version, ivPart, ciphertextPart, tagPart] = value.split(':');
    if (version !== 'v1' || !ivPart || !ciphertextPart || !tagPart) {
      throw new BadRequestException(
        'The saved WordPress JWT is no longer valid. Edit the website connection and save the JWT token again.',
      );
    }
    try {
      const decipher = createDecipheriv(
        'aes-256-gcm',
        this.connectorEncryptionKey(),
        Buffer.from(ivPart, 'base64url'),
      );
      decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
      return Buffer.concat([
        decipher.update(Buffer.from(ciphertextPart, 'base64url')),
        decipher.final(),
      ]).toString('utf8');
    } catch {
      throw new BadRequestException(
        'The saved WordPress JWT was encrypted with a different server key. Edit the website connection and save the JWT token again.',
      );
    }
  }

  private async requireWordPressConnection(storeId: string, request: ConnectorRequest) {
    const store = await this.merchantRepository.getStoreById(storeId);
    if (!store) throw new NotFoundException(`Store '${storeId}' not found`);
    await this.assertWebsiteConnectorAccess(store, request);
    const connector = await this.merchantRepository.getWebsiteConnection(store.id)
      || await this.merchantRepository.getWebsiteConnection(storeId);
    if (!connector?.encryptedJwt || !connector.wordpressUrl) {
      throw new BadRequestException('Connect the WordPress site before syncing the catalog');
    }
    const wordpressJwt = this.decryptConnectorSecret(connector.encryptedJwt);
    if (connector.status !== 'CONNECTED') {
      const validation = await this.pingWordPress(connector.wordpressUrl, wordpressJwt);
      if (!validation.ok) throw new BadRequestException(validation.message);
      await this.merchantRepository.saveWebsiteConnection({
        storeId: store.id,
        merchantId: store.merchantId,
        wordpressUrl: connector.wordpressUrl,
        encryptedJwt: connector.encryptedJwt,
        status: 'CONNECTED',
        lastTestedAt: new Date(),
        lastTestMessage: validation.message,
      });
    }
    return {
      merchantId: store.merchantId,
      storeId: store.id,
      wordpressUrl: connector.wordpressUrl,
      wordpressJwt,
    };
  }

  private async syncStoreCatalog(
    merchantId: string,
    storeId: string,
    wordpressUrl: string,
    wordpressJwt: string,
  ) {
    try {
      return await this.merchantRepository.syncStoreCatalogFromWordPress({
        merchantId,
        storeId,
        wordpressUrl,
        wordpressJwt,
      });
    } catch (error: unknown) {
      if (error instanceof BadRequestException) throw error;
      const message = error instanceof Error ? error.message : String(error);
      throw new BadRequestException(`Could not sync WordPress catalog: ${message}`);
    }
  }

}
