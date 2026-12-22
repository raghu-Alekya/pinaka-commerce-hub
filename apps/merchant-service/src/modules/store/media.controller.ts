import {
  BadRequestException, Body, Controller, Delete, Get, Inject, NotFoundException,
  Param, ParseUUIDPipe, Patch, Post, Query, Req, UploadedFile, UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { randomUUID } from 'node:crypto';
import { extname } from 'node:path';
import { DataSource } from 'typeorm';
import { FileStorageService } from '../file-storage/file-storage.service';
import { MerchantRepository } from '../merchant/merchant.repository';
import { RequireAuth } from '../shared/session-auth.guard';
import { MediaLibraryRepository, normalizedMediaPath } from './media-library.repository';

const MIME_BY_EXTENSION: Record<string, string[]> = {
  '.jpg': ['image/jpeg'], '.jpeg': ['image/jpeg'], '.png': ['image/png'], '.gif': ['image/gif'],
  '.webp': ['image/webp'], '.avif': ['image/avif'], '.svg': ['image/svg+xml'],
  '.mp4': ['video/mp4'], '.m4v': ['video/mp4', 'video/x-m4v'], '.mov': ['video/quicktime'],
  '.webm': ['video/webm'], '.ogv': ['video/ogg'], '.mp3': ['audio/mpeg'], '.m4a': ['audio/mp4'],
  '.wav': ['audio/wav', 'audio/x-wav'], '.ogg': ['audio/ogg'], '.pdf': ['application/pdf'],
  '.txt': ['text/plain'], '.csv': ['text/csv', 'application/vnd.ms-excel'],
  '.doc': ['application/msword'], '.docx': ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  '.xls': ['application/vnd.ms-excel'], '.xlsx': ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  '.ppt': ['application/vnd.ms-powerpoint'], '.pptx': ['application/vnd.openxmlformats-officedocument.presentationml.presentation'],
};

type MediaRequest = { user?: { id?: string } };
type MediaRow = {
  id: string; store_id: string; merchant_id: string; uploaded_by: string | null; file_name: string;
  title: string; alt_text: string; caption: string; description: string; url: string; mime_type: string;
  file_size: number; media_type: string; created_at: Date; updated_at: Date; deleted_at: Date | null;
};

@Controller(['api/v1/stores/:storeId/media', 'connector/api/v1/stores/:storeId/media'])
@RequireAuth()
export class MediaController {
  constructor(
    @Inject(MerchantRepository) private readonly merchants: MerchantRepository,
    @Inject(FileStorageService) private readonly storage: FileStorageService,
    @Inject(MediaLibraryRepository) private readonly mediaLibrary: MediaLibraryRepository,
  ) {}

  private async db(): Promise<DataSource> {
    return this.mediaLibrary.ensureSchema();
  }

  private async scope(storeId: string) {
    const location = await this.merchants.storeFileLocation(storeId);
    if (!location) throw new NotFoundException('Store not found');
    return location;
  }

  private async find(db: DataSource, storeId: string, id: string): Promise<MediaRow> {
    const [row] = await db.query('SELECT * FROM public.media WHERE id=$1::uuid AND store_id=$2::uuid', [id, storeId]);
    if (!row) throw new NotFoundException('Media item not found');
    return row;
  }

  @Post(['', 'upload'])
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 25 * 1024 * 1024 } }))
  async upload(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Req() request: MediaRequest,
    @Body('title') title?: string,
    @Body('alt_text') altText?: string,
    @Body('caption') caption?: string,
    @Body('description') description?: string,
  ) {
    if (!file) throw new BadRequestException('Media file is required (multipart field: file)');
    const extension = extname(file.originalname).toLowerCase();
    if (!MIME_BY_EXTENSION[extension]?.includes(file.mimetype)) {
      throw new BadRequestException('Unsupported file type or extension. Supported: common images, audio, video, PDF, text, CSV, Word, Excel and PowerPoint.');
    }
    const location = await this.scope(storeId);
    const db = await this.db();
    const id = randomUUID();
    const url = await this.storage.saveStoreMedia(location.merchantLabel, location.storeName, file.originalname, file.buffer);
    const mediaType = file.mimetype.startsWith('image/') ? 'image' : file.mimetype.startsWith('video/') ? 'video'
      : file.mimetype.startsWith('audio/') ? 'audio' : 'document';
    try {
      const [media] = await db.query(`INSERT INTO public.media
        (id,merchant_id,store_id,uploaded_by,file_name,title,alt_text,caption,description,url,mime_type,file_size,media_type)
        VALUES($1::uuid,$2::uuid,$3::uuid,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [id, location.merchantId, storeId, request.user?.id ?? null, file.originalname,
        title?.trim() || file.originalname, altText?.trim() || '', caption?.trim() || '', description?.trim() || '', url,
        file.mimetype, file.size, mediaType]);
      return { success: true, media };
    } catch (error) {
      await this.storage.deleteStoreMedia(location.merchantLabel, location.storeName, url);
      throw error;
    }
  }

  @Get()
  async list(
    @Param('storeId', ParseUUIDPipe) storeId: string,
    @Query('page') pageRaw = '1', @Query('limit') limitRaw = '20', @Query('search') search = '',
    @Query('media_type') mediaType = '', @Query('status') status = 'active',
  ) {
    await this.scope(storeId);
    const page = Math.max(1, Number.parseInt(pageRaw, 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(limitRaw, 10) || 20));
    if (!['active', 'trash', 'all'].includes(status)) throw new BadRequestException('status must be active, trash, or all');
    if (mediaType && !['image', 'video', 'audio', 'document'].includes(mediaType)) throw new BadRequestException('Invalid media_type');
    const db = await this.db();
    const params: unknown[] = [storeId];
    const filters = ['store_id=$1::uuid'];
    if (status === 'active') filters.push('deleted_at IS NULL');
    if (status === 'trash') filters.push('deleted_at IS NOT NULL');
    if (mediaType) { params.push(mediaType); filters.push(`media_type=$${params.length}`); }
    if (search.trim()) { params.push(`%${search.trim()}%`); filters.push(`(file_name ILIKE $${params.length} OR title ILIKE $${params.length} OR alt_text ILIKE $${params.length})`); }
    const where = filters.join(' AND ');
    const [{ count }] = await db.query(`SELECT count(*)::int AS count FROM public.media WHERE ${where}`, params);
    params.push(limit, (page - 1) * limit);
    const items = await db.query(`SELECT * FROM public.media WHERE ${where} ORDER BY created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
    return { success: true, items, total: count, page, limit };
  }

  @Get(':mediaId')
  async get(@Param('storeId', ParseUUIDPipe) storeId: string, @Param('mediaId', ParseUUIDPipe) mediaId: string) {
    await this.scope(storeId);
    return { success: true, media: await this.find(await this.db(), storeId, mediaId) };
  }

  @Patch(':mediaId')
  async update(
    @Param('storeId', ParseUUIDPipe) storeId: string, @Param('mediaId', ParseUUIDPipe) mediaId: string,
    @Body() body: { title?: string; alt_text?: string; caption?: string; description?: string },
  ) {
    await this.scope(storeId);
    const fields: Record<string, unknown> = {};
    for (const key of ['title', 'alt_text', 'caption', 'description'] as const) {
      if (body[key] !== undefined) {
        if (typeof body[key] !== 'string') throw new BadRequestException(`${key} must be a string`);
        fields[key] = body[key].trim();
      }
    }
    if (!Object.keys(fields).length) throw new BadRequestException('Provide title, alt_text, caption, or description');
    const db = await this.db();
    await this.find(db, storeId, mediaId);
    const keys = Object.keys(fields);
    const set = keys.map((key, i) => `${key}=$${i + 3}`).join(', ');
    const [media] = await db.query(`UPDATE public.media SET ${set},updated_at=now() WHERE id=$1::uuid AND store_id=$2::uuid RETURNING *`,
      [mediaId, storeId, ...keys.map(key => fields[key])]);
    return { success: true, media };
  }

  @Delete(':mediaId')
  async trash(@Param('storeId', ParseUUIDPipe) storeId: string, @Param('mediaId', ParseUUIDPipe) mediaId: string) {
    await this.scope(storeId);
    const db = await this.db();
    const existing = await this.find(db, storeId, mediaId);
    const mediaPath = normalizedMediaPath(existing.url);
    const [media] = await db.transaction(async manager => {
      await this.mediaLibrary.detachUrlReferences(manager, existing.merchant_id, storeId, existing.url);
      const rows = await manager.query(`UPDATE public.media SET deleted_at=now(),updated_at=now()
        WHERE merchant_id=$1::uuid AND (url=$2 OR position($3 in url)>0) AND deleted_at IS NULL RETURNING *`,
      [existing.merchant_id, existing.url, mediaPath]);
      return rows;
    });
    return { success: true, media };
  }

  @Post(':mediaId/restore')
  async restore(@Param('storeId', ParseUUIDPipe) storeId: string, @Param('mediaId', ParseUUIDPipe) mediaId: string) {
    await this.scope(storeId);
    const db = await this.db();
    const existing = await this.find(db, storeId, mediaId);
    const mediaPath = normalizedMediaPath(existing.url);
    const [media] = await db.query(`UPDATE public.media SET deleted_at=NULL,updated_at=now()
      WHERE merchant_id=$1::uuid AND (url=$2 OR position($3 in url)>0) RETURNING *`,
    [existing.merchant_id, existing.url, mediaPath]);
    return { success: true, media };
  }

  @Delete(':mediaId/permanent')
  async permanentDelete(@Param('storeId', ParseUUIDPipe) storeId: string, @Param('mediaId', ParseUUIDPipe) mediaId: string) {
    const location = await this.scope(storeId);
    const db = await this.db();
    const media = await this.find(db, storeId, mediaId);
    if (!media.deleted_at) throw new BadRequestException('Move media to trash before permanently deleting it');
    const mediaPath = normalizedMediaPath(media.url);
    await db.transaction(async manager => {
      await this.mediaLibrary.detachUrlReferences(manager, media.merchant_id, storeId, media.url);
      await manager.query(`DELETE FROM public.media WHERE merchant_id=$1::uuid AND (url=$2 OR position($3 in url)>0)`,
        [media.merchant_id, media.url, mediaPath]);
    });
    await this.storage.deleteStoreMedia(location.merchantLabel, location.storeName, media.url);
    return { success: true, id: mediaId, deleted: true };
  }
}
