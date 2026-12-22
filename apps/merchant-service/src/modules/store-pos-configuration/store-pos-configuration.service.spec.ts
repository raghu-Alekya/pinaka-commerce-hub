import { ForbiddenException } from '@nestjs/common';
import { StorePosConfigurationsService } from './store-pos-configuration.service';

describe('StorePosConfigurationsService.getStoreBootstrap authorization', () => {
  const merchantId = 'merchant-1';
  const storeOne = { id: 'store-1', merchantId, onboardingSetup: {} };
  const storeTwo = { id: 'store-2', merchantId, onboardingSetup: {} };
  let service: StorePosConfigurationsService;
  let query: jest.Mock;
  let getStoreById: jest.Mock;

  const bootstrap = (storeId: string, user: any) => service.getStoreBootstrap(storeId, undefined, user);

  beforeEach(() => {
    query = jest.fn();
    getStoreById = jest.fn(async (id: string) => id === storeOne.id ? storeOne : id === storeTwo.id
      ? storeTwo : { id, merchantId: 'other-merchant', onboardingSetup: {} });
    const merchants = {
      getStoreById,
      requireDataSource: () => ({ query }),
    } as any;
    service = new StorePosConfigurationsService(merchants, {} as any);
    jest.spyOn(service as any, 'getStoreInfo').mockResolvedValue({});
    jest.spyOn(service as any, 'getStoreWizardRolePermissions').mockResolvedValue([]);
  });

  it('allows a merchant to access their first store', async () => {
    await expect(bootstrap('store-1', { accountType: 'merchant', merchantId })).resolves.toBeDefined();
  });

  it('allows a merchant to access their second store without a token storeId', async () => {
    await expect(bootstrap('store-2', { accountType: 'merchant', merchantId })).resolves.toBeDefined();
  });

  it('rejects a merchant accessing another merchant store', async () => {
    await expect(bootstrap('store-other', { accountType: 'merchant', merchantId })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('allows an employee to access their assigned primary store with permission', async () => {
    query.mockResolvedValueOnce([{ ok: 1 }]).mockResolvedValueOnce([{ ok: 1 }]);
    await expect(bootstrap('store-1', { accountType: 'employee', merchantId, employeeId: 'employee-1' })).resolves.toBeDefined();
  });

  it('allows an employee to access another assigned store, independent of JWT storeId', async () => {
    query.mockResolvedValueOnce([{ ok: 1 }]).mockResolvedValueOnce([{ ok: 1 }]);
    await expect(bootstrap('store-2', { accountType: 'employee', merchantId, employeeId: 'employee-1', storeId: 'store-1' })).resolves.toBeDefined();
  });

  it('rejects an employee accessing an unassigned store', async () => {
    query.mockResolvedValueOnce([]);
    await expect(bootstrap('store-2', { accountType: 'employee', merchantId, employeeId: 'employee-1' })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('rejects an assigned employee without the POS configuration view permission', async () => {
    query.mockResolvedValueOnce([{ ok: 1 }]).mockResolvedValueOnce([]);
    await expect(bootstrap('store-1', { accountType: 'employee', merchantId, employeeId: 'employee-1' })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('keeps POS/device sessions strictly bound to their token store', async () => {
    await expect(bootstrap('store-2', { merchantId, storeId: 'store-1', deviceId: 'device-1' })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('allows platform administrators according to the existing role allowlist', async () => {
    await expect(bootstrap('store-1', { role: 'ADMIN' })).resolves.toBeDefined();
  });
});
