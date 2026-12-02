import { createReadStream } from 'node:fs';
import { parse } from 'csv-parse';

export const PRODUCT_CSV_BATCH_SIZE = 200;

export const REQUIRED_CSV_HEADERS = ['Type', 'SKU', 'Name', 'Regular price'] as const;

export type CsvRecord = Record<string, string>;

export type CsvParseSummary = {
  totalRows: number;
  batchCount: number;
  batchSize: number;
};

/**
 * Reads a CSV from disk in batches.
 * onBatch must finish before the next batch is read.
 */
export async function streamProductCsv(
  filePath: string,
  onBatch: (batch: CsvRecord[], batchNumber: number) => Promise<void>,
): Promise<CsvParseSummary> {
  let headersChecked = false;
  const parser = createReadStream(filePath).pipe(parse({
    bom: true,
    columns: (headers: string[]) => {
      headersChecked = true;
      const missing = REQUIRED_CSV_HEADERS.filter((header) => !headers.includes(header));
      if (missing.length > 0) {
        throw new Error(`Missing required CSV columns: ${missing.join(', ')}`);
      }
      return headers.map((header) => header.trim());
    },
    relax_column_count: true,
    relax_quotes: true,
    skip_empty_lines: true,
    trim: true,
  }));

  let batch: CsvRecord[] = [];
  let totalRows = 0;
  let batchCount = 0;

  try {
    for await (const record of parser) {
      batch.push(record as CsvRecord);
      totalRows += 1;
      if (batch.length >= PRODUCT_CSV_BATCH_SIZE) {
        batchCount += 1;
        await onBatch(batch, batchCount);
        batch = [];
      }
    }
    if (batch.length > 0) {
      batchCount += 1;
      await onBatch(batch, batchCount);
    }
  } catch (error) {
    parser.destroy();
    throw error;
  }

  if (!headersChecked) {
    throw new Error('CSV header row is missing');
  }

  return {
    totalRows,
    batchCount,
    batchSize: PRODUCT_CSV_BATCH_SIZE,
  };
}