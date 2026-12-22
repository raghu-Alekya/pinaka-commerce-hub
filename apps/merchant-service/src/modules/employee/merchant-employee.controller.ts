import { EmployeeValidationPipe, EmployeeResponseInterceptor } from './workforce-validation.pipe';
import { BadRequestException, Body, CanActivate, Controller, Delete, ExecutionContext, ForbiddenException, Get, Inject, Injectable, NotFoundException, Param, Patch, Post, Put, Query, Req, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { unlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { RelationshipOwnerGuard, relationshipUserId } from '../shared/relationships.controller';
import type { RelationshipRequest } from '../shared/relationships.controller';
import { MerchantRepository } from '../merchant/merchant.repository';
import { CreateEmployeeDto as CreateEmployeeDtoRuntime, UpdateEmployeeDto as UpdateEmployeeDtoRuntime } from './employee.dto';
import type { CreateEmployeeDto, UpdateEmployeeDto } from './employee.dto';
import { MediaLibraryRepository } from '../store/media-library.repository';

const employeeImageDirectory = join(process.cwd(), 'uploads', 'employees');
mkdirSync(employeeImageDirectory, { recursive: true });
const { memoryStorage } = require('multer');
const employeeImageUpload = FileInterceptor('image', {
  storage: memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 1 },
  fileFilter: (_request: unknown, file: { mimetype: string }, callback: (error: Error | null, accept: boolean) => void) => {
    const allowed = ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype);
    callback(allowed ? null : new BadRequestException('Profile image must be JPG, PNG, or WebP'), allowed);
  },
});

type UploadedEmployeeImage = { buffer: Buffer; mimetype: string };

@UseInterceptors(EmployeeResponseInterceptor)
@UseGuards(RelationshipOwnerGuard)
@Controller(['api/v1/merchants/:merchantId/employees', 'connector/api/v1/merchants/:merchantId/employees'])
export class MerchantEmployeeController {
  constructor(
    @Inject(MerchantRepository) private readonly repository: MerchantRepository,
    @Inject(MediaLibraryRepository) private readonly mediaLibrary: MediaLibraryRepository,
  ) {}

  private async syncEmployeeMedia(employee: Record<string, any> | null, actor?: string) {
    if (!employee?.id || !Array.isArray(employee.storeAssignments)) return;
    await Promise.all(employee.storeAssignments.map((assignment: Record<string, unknown>) =>
      assignment.storeId
        ? this.mediaLibrary.registerEmployeeProfilePhoto(String(assignment.storeId), String(employee.id), actor)
        : Promise.resolve(),
    ));
  }

  @Get()
  async list(@Param('merchantId') merchantId: string, @Query('status') status?: string) {
    const merchantUuid = await this.requireMerchantId(merchantId);
    const employees = await this.repository.listEmployees(merchantUuid, status);
    const statistics = await this.repository.employeeStatistics(merchantUuid);
    return {
      success: true,
      count: employees.length,
      active_employees_count: employees.filter(employee => !employee.isDeleted && employee.status === 'ACTIVE').length,
      inactive_employees_count: employees.filter(employee => !employee.isDeleted && employee.status === 'INACTIVE').length,
      statistics,
      employees,
    };
  }

  @Get(':idOrCode')
  async get(@Param('merchantId') merchantId: string, @Param('idOrCode') idOrCode: string) {
    const merchantUuid = await this.requireMerchantId(merchantId);
    const employee = await this.repository.getEmployeeDetails(merchantUuid, idOrCode);
    if (!employee) throw new NotFoundException(`Employee '${idOrCode}' not found for merchant '${merchantId}'`);
    return { success: true, employee };
  }

  @Post()
  @UseInterceptors(employeeImageUpload)
  async create(@Param('merchantId') merchantId: string, @Body(new EmployeeValidationPipe({ expectedType: CreateEmployeeDtoRuntime, transform: true, whitelist: true, forbidNonWhitelisted: true })) body: CreateEmployeeDto | Record<string, any>, @Req() request: RelationshipRequest, @UploadedFile() file?: UploadedEmployeeImage) {
    let imageUrl: string | undefined;
    let saved = false;
    try {
      const merchantUuid = await this.requireMerchantId(merchantId);
      body.merchantId = merchantUuid;
      body.createdBy = relationshipUserId(request);
      if (file) { imageUrl = await this.saveImage(file); body.profileImageUrl = imageUrl; }
      const created = await this.repository.createEmployee(body as CreateEmployeeDto);
      saved = true;
      const employee = await this.repository.getEmployeeDetails(merchantUuid, created.id);
      await this.syncEmployeeMedia(employee, request.user?.id);
      return { success: true, message: 'Employee workforce record created successfully', employee };
    } catch (error) {
      if (!saved && imageUrl) await this.removeLocalImage(imageUrl);
      throw error;
    }
  }

  @Put(':idOrCode')
  @UseInterceptors(employeeImageUpload)
  async update(@Param('merchantId') merchantId: string, @Param('idOrCode') idOrCode: string, @Body(new EmployeeValidationPipe({ expectedType: UpdateEmployeeDtoRuntime, transform: true, whitelist: true, forbidNonWhitelisted: true })) body: UpdateEmployeeDto | Record<string, any>, @Req() request: RelationshipRequest, @UploadedFile() file?: UploadedEmployeeImage) {
    let imageUrl: string | undefined;
    let saved = false;
    try {
      const merchantUuid = await this.requireMerchantId(merchantId);
      body.updatedBy = relationshipUserId(request);
      const current = await this.repository.getEmployeeDetails(merchantUuid, idOrCode);
      if (!current) throw new NotFoundException(`Employee '${idOrCode}' not found`);
      if (file) { imageUrl = await this.saveImage(file); body.profileImageUrl = imageUrl; }
      const updated = await this.repository.updateEmployee(merchantUuid, idOrCode, body as UpdateEmployeeDto);
      if (!updated) throw new NotFoundException(`Employee '${idOrCode}' not found`);
      saved = true;
      if (body.profileImageUrl !== undefined && body.profileImageUrl !== current.profileImageUrl) await this.removeLocalImage(current.profileImageUrl);
      const employee = await this.repository.getEmployeeDetails(updated.merchantId, updated.id);
      await this.syncEmployeeMedia(employee, request.user?.id);
      return { success: true, message: 'Employee record updated successfully', employee };
    } catch (error) {
      if (!saved && imageUrl) await this.removeLocalImage(imageUrl);
      throw error;
    }
  }

  @Patch(':idOrCode')
  @UseInterceptors(employeeImageUpload)
  patch(@Param('merchantId') merchantId: string, @Param('idOrCode') idOrCode: string, @Body(new EmployeeValidationPipe({ expectedType: UpdateEmployeeDtoRuntime, transform: true, whitelist: true, forbidNonWhitelisted: true })) body: UpdateEmployeeDto | Record<string, any>, @Req() request: RelationshipRequest, @UploadedFile() file?: UploadedEmployeeImage) {
    return this.update(merchantId, idOrCode, body, request, file);
  }

  private async saveImage(file: UploadedEmployeeImage): Promise<string> {
    const extension = file.mimetype === 'image/png' ? '.png' : file.mimetype === 'image/webp' ? '.webp' : '.jpg';
    const filename = `${randomUUID()}${extension}`;
    await writeFile(join(employeeImageDirectory, filename), file.buffer);
    return `/uploads/employees/${filename}`;
  }

  @Delete(':idOrCode')
  async delete(@Param('merchantId') merchantId: string, @Param('idOrCode') idOrCode: string, @Req() request: RelationshipRequest) {
    const merchantUuid = await this.requireMerchantId(merchantId);
    const deleted = await this.repository.deleteEmployee(merchantUuid, idOrCode, relationshipUserId(request));
    if (!deleted) throw new NotFoundException(`Employee '${idOrCode}' not found for merchant '${merchantId}'`);
    return { success: true, message: 'Employee record soft-deleted successfully' };
  }

  private async requireMerchantId(identifier: string): Promise<string> {
    const id = await this.repository.resolveMerchantUuid(identifier);
    if (!id) throw new NotFoundException(`Merchant '${identifier}' not found`);
    return id;
  }

  private async removeLocalImage(value: unknown): Promise<void> {
    if (typeof value !== 'string' || !value.startsWith('/uploads/employees/')) return;
    await unlink(join(employeeImageDirectory, basename(value))).catch(() => undefined);
  }
}

type MerchantTokenRequest = { user?: { id?: string; merchantId?: string } };

@Injectable()
export class MerchantEmployeeTokenGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    if (process.env.SKIP_AUTH === 'true') return true;
    const request = context.switchToHttp().getRequest<MerchantTokenRequest>();
    if (!request.user?.merchantId) throw new ForbiddenException('A merchant-scoped access token is required');
    return true;
  }
}

/** Employee writes for merchant-scoped tokens, separate from admin-only employee routes. */
@UseGuards(MerchantEmployeeTokenGuard)
@UseInterceptors(EmployeeResponseInterceptor)
@Controller(['connector/api/v1/merchant/employees', 'api/v1/merchant/employees'])
export class MerchantTokenEmployeeController {
  constructor(
    @Inject(MerchantRepository) private readonly repository: MerchantRepository,
    @Inject(MediaLibraryRepository) private readonly mediaLibrary: MediaLibraryRepository,
  ) {}



  @Put(':idOrCode')
  @Patch(':idOrCode')
  async update(
    @Param('idOrCode') idOrCode: string,
    @Body(new EmployeeValidationPipe({ expectedType: UpdateEmployeeDtoRuntime, transform: true, whitelist: true, forbidNonWhitelisted: true })) body: UpdateEmployeeDto,
    @Req() request: MerchantTokenRequest,
    @Query() query: Record<string, string>,
  ) {
    const merchantId = await this.merchantId(request);
    const storeId = query.storeId || query.store_id;
    if (!await this.repository.getEmployeeDetails(merchantId, idOrCode)) throw new NotFoundException(`Employee '${idOrCode}' not found`);
    body.updatedBy = request.user?.id;
    const loginPin = body.loginPin;
    delete body.loginPin;
    if (loginPin !== undefined && !storeId) throw new BadRequestException('storeId query parameter is required when setting loginPin');
    const updated = await this.repository.updateEmployee(merchantId, idOrCode, body);
    if (!updated) throw new NotFoundException(`Employee '${idOrCode}' not found`);
    if (loginPin !== undefined && !await this.repository.setEmployeeStorePin(merchantId, idOrCode, storeId!, loginPin)) throw new NotFoundException(`Employee '${idOrCode}' not found`);
    const employee = await this.repository.getEmployeeDetails(merchantId, updated.id);
    if (storeId) await this.mediaLibrary.registerEmployeeProfilePhoto(storeId, idOrCode, request.user?.id);
    return { success: true, message: 'Employee record updated successfully', employee };
  }



  private async merchantId(request: MerchantTokenRequest): Promise<string> {
    const merchantId = await this.repository.resolveMerchantUuid(request.user!.merchantId!);
    if (!merchantId) throw new NotFoundException('Token merchant was not found');
    return merchantId;
  }
}
