export function displayCreatedVia(value: string | null | undefined): string {
  const createdVia = String(value ?? '').trim();
  if (createdVia.toLowerCase() === 'pinaka_pos') return 'rest-api';
  return createdVia || 'rest-api';
}
