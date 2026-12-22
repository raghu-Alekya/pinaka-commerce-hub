import assert from 'node:assert/strict';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { MerchantRepository } from '../merchant/merchant.repository';
import { DeviceActivationController } from './device-activation.controller';
import { DeviceRepository } from './device.repository';
import { RecordStatus } from '../../entities/commerce-enums';

async function main() {
  const merchantRepository = new MerchantRepository();
  const deviceRecord: Record<string, any> = {
    id: 'device-uuid',
    deviceCode: 'DVC_00001',
    deviceName: 'POS terminal',
    merchantId: 'merchant-uuid',
    deviceActiveCode: 'PK-123456',
    serialNumber: 'SN-UNASSIGNED',
    deviceId: null,
    status: 'ACTIVE',
  };
  let serialOwnedByAnotherDevice = false;
  const dataSource = {
    transaction: async (callback: (manager: any) => Promise<any>) =>
      callback({
        query: async (sql: string, parameters: unknown[] = []) => {
          if (sql.includes('lower(btrim(serial_number))')) {
            return serialOwnedByAnotherDevice && parameters[0] === deviceRecord.merchantId
              ? [{ id: 'another-device-uuid' }]
              : [];
          }
          if (sql.includes('pg_advisory_xact_lock')) return [];
          if (sql.includes('FROM public.devices')) {
            return parameters[0] === deviceRecord.deviceActiveCode
              ? [{ ...deviceRecord }]
              : [];
          }
          if (sql.includes('FROM public.store_devices') || sql.includes('FROM public.merchant_devices')) {
            return [];
          }
          if (sql.includes('INSERT INTO public.store_devices') || sql.includes('UPDATE public.store_devices') ||
              sql.includes('INSERT INTO public.merchant_devices') || sql.includes('UPDATE public.merchant_devices')) {
            return [];
          }
          if (sql.includes('FROM public.merchants')) {
            return [
              {
                id: 'merchant-uuid',
                merchantCode: 'MCH-1',
                businessDisplayName: 'Test merchant',
              },
            ];
          }
          if (sql.includes('FROM public.stores')) {
            return [
              {
                id: 'store-uuid',
                storeCode: 'STORE-1',
                storeName: 'Test store',
              },
            ];
          }
          if (sql.includes('UPDATE public.devices')) {
            if (sql.includes('SET device_id')) {
              deviceRecord.deviceId = parameters[0];
              deviceRecord.serialNumber = parameters[1] as string;
            }
            return [];
          }
          throw new Error(`Unexpected transaction query: ${sql}`);
        },
      }),
  };
  Object.assign(merchantRepository, { requireDataSource: () => dataSource });
  const sessions = {
    createSession: async () => ({ accessToken: 'test-token' }),
  };
  const controller = new DeviceActivationController(
    sessions as any,
    merchantRepository,
  );

  const activated = await controller.activate({
    activationCode: 'PK-123456',
    serialNumber: 'SUNMI-D3-ABC123',
  });
  assert.equal(deviceRecord.deviceId, 'SUNMI-D3-ABC123');
  assert.equal(deviceRecord.serialNumber, 'SUNMI-D3-ABC123');
  assert.equal(activated.message, 'Device activated successfully');

  const repeated = await controller.activate({
    activationCode: 'PK-123456',
    serialNumber: 'SUNMI-D3-ABC123',
  });
  assert.equal(repeated.success, true);
  assert.equal(repeated.message, 'This device is already activated');

  deviceRecord.deviceId = null;
  const repairedRepeat = await controller.activate({
    activationCode: 'PK-123456',
    serialNumber: 'SUNMI-D3-ABC123',
  });
  assert.equal(deviceRecord.deviceId, 'SUNMI-D3-ABC123');
  assert.equal(repairedRepeat.message, 'This device is already activated');

  serialOwnedByAnotherDevice = true;
  await assert.rejects(
    () => controller.activate({
      activationCode: 'PK-123456',
      serialNumber: 'SERIAL-USED-ON-ANOTHER-DEVICE',
    }),
    ConflictException,
  );
  serialOwnedByAnotherDevice = false;

  deviceRecord.deviceId = 'OTHER-DEVICE';
  await assert.rejects(
    () =>
      controller.activate({
        activationCode: 'PK-123456',
        serialNumber: 'SUNMI-D3-ABC123',
      }),
    ConflictException,
  );
  deviceRecord.deviceId = 'SUNMI-D3-ABC123';

  await assert.rejects(
    () =>
      controller.activate({
        activationCode: 'not-a-code',
        serialNumber: 'SUNMI-D3-ABC123',
      }),
    BadRequestException,
  );
  await assert.rejects(
    () => controller.activate({ activationCode: 'PK-123456' }),
    BadRequestException,
  );

  const createRepository = new MerchantRepository();
  let terminalLimit: number | null = 14;
  let deviceCount = 2;
  let serialExists = false;
  const transactionDataSource = {
    transaction: async (callback: (manager: any) => Promise<any>) =>
      callback({
        query: async (sql: string, params?: unknown[]) => {
          if (sql.includes('lower(btrim(serial_number))')) {
            assert.match(sql, /merchant_id::text = \$1/);
            assert.equal(params?.[1], 'SN-UNASSIGNED-02');
            return serialExists && params?.[0] === 'merchant-uuid' ? [{ exists: 1 }] : [];
          }
          if (sql.includes('AS "terminalLimit"')) {
            assert.match(sql, /to_jsonb\(p\)->>'included_terminals'/);
            assert.match(sql, /to_jsonb\(p\)->>'terminal_limit'/);
            return terminalLimit === null ? [] : [{ terminalLimit }];
          }
          if (sql.includes('count(*)')) {
            assert.match(sql, /status = 'ACTIVE'/);
            assert.match(sql, /COALESCE\(is_deleted, false\) = false/);
            return [{ count: deviceCount }];
          }
          if (sql.includes('MAX(substring')) return [{ maxCode: null }];
          if (sql.includes('SELECT 1 FROM public.devices')) return [];
          return [];
        },
        getRepository: () => ({
          create: (value: any) => value,
          save: async (value: any) => value,
        }),
      }),
  };
  Object.assign(createRepository, {
    requireDataSource: () => transactionDataSource,
  });
  const deviceRepository = new DeviceRepository(createRepository);
  const createDevice = (merchantId = 'merchant-uuid') => deviceRepository.createDeviceWithMerchantMapping({
    id: 'device-uuid-2',
    deviceType: 'POS Terminal',
    merchantId,
    serialNumber: ' SN-UNASSIGNED-02 ',
    createdBy: 'user-uuid',
    updatedBy: 'user-uuid',
  });
  const created = await createDevice();
  assert.match(created.deviceActiveCode || '', /^PK-\d{6}$/);
  deviceCount = 14;
  await assert.rejects(createDevice, /Plan allows 14 devices/);
  deviceCount = 2;
  await createDevice();
  serialExists = true;
  await assert.rejects(() => createDevice(), /Device serial number already exists for this merchant/);
  await createDevice('other-merchant');
  terminalLimit = 0;
  deviceCount = 0;
  await assert.rejects(createDevice, /Plan allows 0 devices/);
  terminalLimit = null;
  await assert.rejects(createDevice, /Merchant has no active plan/);


  // Device status updates must enforce the same plan limit as device creation.
  const updateMerchantRepository = new MerchantRepository();
  let activeCount = 6;
  let planLimit = 14;
  let updateStatus = RecordStatus.INACTIVE;
  let countQueries = 0;
  const updateDeviceRecord: any = {
    id: 'inactive-device-uuid',
    merchantId: 'merchant-uuid',
    status: RecordStatus.INACTIVE,
  };
  const updateDataSource = {
    transaction: async (callback: (manager: any) => Promise<any>) =>
      callback({
        query: async (sql: string) => {
          if (sql.includes('AS "terminalLimit"')) {
            assert.match(sql, /to_jsonb\(p\)->>'included_terminals'/);
            return [{ terminalLimit: planLimit }];
          }
          if (sql.includes('count(*)')) {
            countQueries += 1;
            return [{ count: activeCount }];
          }
          return [];
        },
        getRepository: () => ({
          findOne: async () => ({ ...updateDeviceRecord, status: updateStatus }),
          save: async (value: any) => value,
        }),
      }),
  };
  Object.assign(updateMerchantRepository, {
    deviceRepo: {},
    dataSource: updateDataSource,
  });

  const activatedDevice = await updateMerchantRepository.updateDevice(
    'inactive-device-uuid',
    { status: RecordStatus.ACTIVE },
  );
  assert.equal(activatedDevice.status, RecordStatus.ACTIVE);

  activeCount = 14;
  await assert.rejects(
    () => updateMerchantRepository.updateDevice('inactive-device-uuid', {
      status: RecordStatus.ACTIVE,
    }),
    /Plan allows 14 devices; 14 are already active/,
  );

  activeCount = 13;
  const lastSlotDevice = await updateMerchantRepository.updateDevice(
    'inactive-device-uuid',
    { status: RecordStatus.ACTIVE },
  );
  assert.equal(lastSlotDevice.status, RecordStatus.ACTIVE);

  // Repeated activation of an already-active device must not run/count again.
  updateStatus = RecordStatus.ACTIVE;
  const countBeforeRepeat = countQueries;
  await updateMerchantRepository.updateDevice('inactive-device-uuid', {
    status: RecordStatus.ACTIVE,
  });
  assert.equal(countQueries, countBeforeRepeat);

  // The legacy store device-create path also limits active devices only.
  const legacyRepository = new MerchantRepository();
  let legacyActiveCount = 14;
  let legacyPlanQueries = 0;
  let legacySavedDevice: any;
  Object.assign(legacyRepository, {
    deviceRepo: {},
    dataSource: {
      transaction: async (callback: (manager: any) => Promise<any>) =>
        callback({
          query: async (sql: string) => {
            if (sql.includes('p.terminal_limit')) {
              legacyPlanQueries += 1;
              assert.match(sql, /to_jsonb\(p\)->>'included_terminals'/);
              return [{ terminalLimit: 14 }];
            }
            if (sql.includes('count(*)')) return [{ count: legacyActiveCount }];
            return [];
          },
          getRepository: () => ({
            create: (value: any) => value,
            save: async (value: any) => {
              legacySavedDevice = value;
              return value;
            },
          }),
        }),
    },
  });
  const legacyDevice = (status: string) => legacyRepository.createDevice({
    id: 'legacy-device-uuid',
    merchantId: 'merchant-uuid',
    serialNumber: 'SN-LEGACY',
    status,
  });
  await assert.rejects(
    () => legacyDevice('Active'),
    /Plan allows 14 devices; 14 are already active/,
  );
  const planQueriesAtLimit = legacyPlanQueries;
  await legacyDevice('Inactive');
  assert.equal(legacySavedDevice.status, RecordStatus.INACTIVE);
  assert.equal(legacyPlanQueries, planQueriesAtLimit);

  console.log(
    'PASS: Device activation persists both identifiers, is idempotent, and creates an activation code',
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
