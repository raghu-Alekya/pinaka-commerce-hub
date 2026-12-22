import { BadRequestException, ConflictException, Inject, Injectable } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import { MerchantRepository } from '../merchant/merchant.repository';
import { MerchantDeviceEntity } from '../../entities/merchant-device.entity';
import { DeviceEntity } from '../../entities/device.entity';
import { RecordStatus } from '../../entities/commerce-enums';

@Injectable()
export class DeviceRepository {
  constructor(@Inject(MerchantRepository) private readonly merchants: MerchantRepository) {}

  async createDeviceWithMerchantMapping(data: {
    id: string;
    deviceId?: string | null;
    deviceName?: string;
    deviceCode?: string;
    deviceType: string;
    merchantId: string;
    merchantName?: string;
    serialNumber?: string | null;
    activationCode?: string | null;
    notes?: string | null;
    status?: RecordStatus;
    createdBy: string;
    updatedBy: string;
  }): Promise<DeviceEntity> {
    try {
      return await this.merchants.requireDataSource().transaction(async manager => {
        await manager.query('SELECT id FROM public.merchants WHERE id = $1 FOR UPDATE', [data.merchantId]);
        const [plan] = await manager.query(`
          SELECT COALESCE(
              NULLIF(to_jsonb(p)->>'terminal_limit', '')::integer,
              NULLIF(to_jsonb(p)->>'terminalLimit', '')::integer,
              NULLIF(to_jsonb(p)->>'included_terminals', '')::integer,
              NULLIF(to_jsonb(p)->>'includedTerminals', '')::integer
            ) AS "terminalLimit"
          FROM public.subscriptions s
          JOIN public.plans p ON p.id::text = COALESCE(to_jsonb(s)->>'plan_id', to_jsonb(s)->>'planId')
          WHERE COALESCE(to_jsonb(s)->>'merchant_id', to_jsonb(s)->>'merchantId') = $1
            AND s.status = 'ACTIVE'
          ORDER BY s.created_at DESC NULLS LAST, s.id DESC
          LIMIT 1
        `, [data.merchantId]);
        if (plan?.terminalLimit == null) {
          throw new BadRequestException('Merchant has no active plan with a terminal limit');
        }
        const [{ count }] = await manager.query(`
          SELECT count(*)::integer AS count
          FROM public.devices
          WHERE merchant_id::text = $1 AND status = 'ACTIVE' AND COALESCE(is_deleted, false) = false
        `, [data.merchantId]);
        if (Number(count) >= Number(plan.terminalLimit)) {
          throw new ConflictException(`Plan allows ${plan.terminalLimit} devices; ${count} are already active. Inactivate a device before activating this device.`);
        }

        const serialNumber = data.serialNumber?.trim() || null;
        if (serialNumber) {
          const [duplicate] = await manager.query(`
            SELECT 1 FROM public.devices
            WHERE merchant_id::text = $1 AND COALESCE(is_deleted, false) = false
              AND lower(btrim(serial_number)) = lower($2)
            LIMIT 1
          `, [data.merchantId, serialNumber]);
          if (duplicate) throw new ConflictException('Device serial number already exists for this merchant');
        }

        // Serialize code allocation so concurrent creates cannot choose the same code.
        await manager.query('SELECT pg_advisory_xact_lock(724621, 56)');
        const rows: Array<{ maxCode: string | null }> = await manager.query(`
          SELECT MAX(substring(device_code FROM '^DVC[-_]([0-9]+)$')::bigint)::text AS "maxCode"
          FROM public.devices
          WHERE device_code ~ '^DVC[-_][0-9]+$'
        `);
        const nextCode = Number(rows[0]?.maxCode ?? 0) + 1;
        const deviceCode = `DVC_${String(nextCode).padStart(5, '0')}`;
        let deviceActiveCode = data.activationCode?.trim() || '';
        if (deviceActiveCode) {
          const existing = await manager.query(
            'SELECT 1 FROM public.devices WHERE device_active_code = $1 OR authorization_code = $1 LIMIT 1',
            [deviceActiveCode],
          );
          if (existing.length > 0) throw new ConflictException('Activation key already exists');
        } else {
          for (let attempt = 0; attempt < 10; attempt += 1) {
            const candidate = `PK-${randomInt(100000, 1000000)}`;
            const existing = await manager.query(
              'SELECT 1 FROM public.devices WHERE device_active_code = $1 OR authorization_code = $1 LIMIT 1',
              [candidate],
            );
            if (existing.length === 0) {
              deviceActiveCode = candidate;
              break;
            }
          }
        }
        if (!deviceActiveCode) {
          throw new ConflictException('Unable to allocate a unique device activation code');
        }
        const deviceRepository = manager.getRepository(DeviceEntity);
        const device = await deviceRepository.save(deviceRepository.create({
          id: data.id,
          deviceId: data.deviceId ?? null,
          deviceActiveCode,
          authorizationCode: deviceActiveCode,
          deviceName: data.deviceName || 'Unnamed device',
          deviceCode,
          deviceType: data.deviceType,
          merchantId: data.merchantId,
          merchantName: data.merchantName || data.merchantId,
          serialNumber,
          notes: data.notes ?? null,
          status: data.status || RecordStatus.ACTIVE,
          createdBy: data.createdBy,
          updatedBy: data.updatedBy,
        }));

        const mappingRepository = manager.getRepository(MerchantDeviceEntity);
        await mappingRepository.save(mappingRepository.create({
          deviceId: device.id,
          merchantId: data.merchantId,
          createdBy: data.createdBy,
          updatedBy: data.updatedBy,
          isDeleted: false,
        }));
        return device;
      });
    } catch (error: any) {
      if ((error?.driverError?.code || error?.code) === '23505') {
        throw new ConflictException('Device code or activation code already exists');
      }
      throw error;
    }
  }
  //

  private repository() {
    return this.merchants.requireDataSource().getRepository(MerchantDeviceEntity);
  }

  async findDevicesByMerchant(merchantId: string): Promise<DeviceEntity[]> {
    const rows = await this.repository()
      .createQueryBuilder('mapping')
      .innerJoinAndSelect('mapping.device', 'device', 'device.isDeleted = false')
      // merchant_devices.merchant_id is varchar in databases created by the
      // current schema bootstrap, so compare as text instead of uuid.
      .where('mapping.merchant_id::text = CAST(:merchantId AS text)', { merchantId })
      .andWhere('device.merchant_id::text = CAST(:merchantId AS text)', { merchantId })
      .andWhere('mapping.isDeleted = false')
      .orderBy('mapping.createdAt', 'DESC')
      .getMany();
    return rows.flatMap(mapping => mapping.device ? [mapping.device] : []);
  }

  async findAvailableDevicesByMerchant(merchantId: string): Promise<DeviceEntity[]> {
    return this.merchants.requireDataSource().getRepository(DeviceEntity)
      .createQueryBuilder('device')
      .where(`device.id IN (
        SELECT merchant_device.device_id
        FROM public.merchant_devices merchant_device
        WHERE merchant_device.merchant_id = :merchantId
          AND merchant_device.is_deleted = false
      )`, { merchantId })
      .andWhere('device.merchant_id::text = CAST(:merchantId AS text)', { merchantId })
      .andWhere('device.is_deleted = false')
      .andWhere(`NOT EXISTS (
        SELECT 1 FROM public.store_devices store_device
        WHERE store_device.device_id = device.id
          AND store_device.is_mapped = true
          AND store_device.is_deleted = false
      )`)
      .orderBy('device.created_at', 'DESC')
      .getMany();
  }

  async queryDevicesByMerchant(filters: {
    merchantId: string;
    page: number;
    limit: number;
    search?: string;
    deviceType?: string;
    status?: string;
    from?: Date;
    to?: Date;
  }): Promise<{ devices: DeviceEntity[]; total: number; summary: Record<string, number> }> {
    const repository = this.merchants.requireDataSource().getRepository(DeviceEntity);
    const buildQuery = (withFilters: boolean) => {
      const query = repository.createQueryBuilder('device')
        .where('device.merchant_id::text = CAST(:merchantId AS text)', { merchantId: filters.merchantId })
        .andWhere('device.is_deleted = false');

      if (!withFilters) return query;
      if (filters.search) {
        query.andWhere(
          '(device.device_name ILIKE :search OR device.device_code ILIKE :search OR device.serial_number ILIKE :search)',
          { search: `%${filters.search}%` },
        );
      }
      if (filters.deviceType) query.andWhere('device.device_type = :deviceType', { deviceType: filters.deviceType });
      if (filters.status?.toLowerCase() === 'active' || filters.status?.toLowerCase() === 'offline') {
        query.andWhere(`device.status = 'ACTIVE'`);
      }
      if (filters.status?.toLowerCase() === 'inactive') query.andWhere(`device.status = 'INACTIVE'`);
      if (filters.status?.toLowerCase() === 'online') query.andWhere('1 = 0');
      if (filters.from) query.andWhere('device.created_at >= :from', { from: filters.from });
      if (filters.to) query.andWhere('device.created_at < :to', { to: filters.to });
      return query;
    };

    const [devices, total] = await buildQuery(true)
      .orderBy('device.createdAt', 'DESC')
      .skip((filters.page - 1) * filters.limit)
      .take(filters.limit)
      .getManyAndCount();
    const summaryRows = await buildQuery(false)
      .select('device.status', 'status')
      .addSelect('COUNT(DISTINCT device.id)', 'count')
      .groupBy('device.status')
      .getRawMany();
    const summary = Object.fromEntries(
      summaryRows.map((row: { status: string; count: string | number }) => [
        String(row.status).toLowerCase(),
        Number(row.count),
      ]),
    );
    return { devices, total, summary };
  }

  async updateMerchantForDevice(deviceId: string, merchantId: string, actorId: string): Promise<void> {
    await this.repository().update(
      { deviceId, isDeleted: false },
      { merchantId, updatedBy: actorId },
    );
  }

}
