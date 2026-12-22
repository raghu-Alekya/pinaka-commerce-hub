import { BadGatewayException, Injectable, InternalServerErrorException } from '@nestjs/common';
import { OrderoutOnboardingRequestDto } from './orderout-onboarding.dto';

export interface OrderoutHttpResult {
  status: number;
  body: Record<string, unknown>;
  account_id: string | null;
  restaurant_id: string | null;
}

@Injectable()
export class OrderoutClient {
  async onboardRestaurant(body: OrderoutOnboardingRequestDto): Promise<OrderoutHttpResult> {
    const apiKey = process.env.ORDEROUT_API_KEY?.trim();
    if (!apiKey) {
      throw new InternalServerErrorException('ORDEROUT_API_KEY is not configured');
    }
    const baseUrl = (process.env.ORDEROUT_API_BASE_URL || 'https://api.orderout.co').replace(/\/$/, '');
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/api/onboarding/`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'api-key': apiKey,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw new BadGatewayException('OrderOut did not respond');
    }

    const raw = await response.text();
    return {
      status: response.status,
      body: parseJsonObject(raw),
      account_id: readJsonId(raw, 'account'),
      restaurant_id: readJsonId(raw, 'restaurant'),
    };
  }

  async createAccount(body: {
    account_name: string;
    account_manager_email: string;
    account_manager_firstname: string;
    account_manager_lastname: string;
    account_manager_phone: string;
  }): Promise<{ status: number; body: Record<string, unknown>; account_id: string | null }> {
    const apiKey = process.env.ORDEROUT_API_KEY?.trim();
    if (!apiKey) {
      throw new InternalServerErrorException('ORDEROUT_API_KEY is not configured');
    }
    const baseUrl = (process.env.ORDEROUT_API_BASE_URL || 'https://api.orderout.co').replace(/\/$/, '');
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/api/pos/account/`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'api-key': apiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw new BadGatewayException('OrderOut did not respond');
    }
    const raw = await response.text();
    return { status: response.status, body: parseJsonObject(raw), account_id: readJsonId(raw, 'id') };
  }

  async createRestaurant(
    account_id: string,
    body: {
      street_address: string;
      city: string;
      state: string;
      zipcode: string;
      country: string;
      name: string;
      pos_uuid: string;
    },
  ): Promise<{ status: number; body: Record<string, unknown>; restaurant_id: string | null }> {
    const apiKey = process.env.ORDEROUT_API_KEY?.trim();
    if (!apiKey) throw new InternalServerErrorException('ORDEROUT_API_KEY is not configured');
    const baseUrl = (process.env.ORDEROUT_API_BASE_URL || 'https://api.orderout.co').replace(/\/$/, '');
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/api/pos/account/${encodeURIComponent(account_id)}/restaurant`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'api-key': apiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw new BadGatewayException('OrderOut did not respond');
    }
    const raw = await response.text();
    return { status: response.status, body: parseJsonObject(raw), restaurant_id: readJsonId(raw, 'id') };
  }

  async updateRestaurant(
    restaurant_id: string,
    body: Record<string, string>,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const apiKey = process.env.ORDEROUT_API_KEY?.trim();
    if (!apiKey) throw new InternalServerErrorException('ORDEROUT_API_KEY is not configured');
    const baseUrl = (process.env.ORDEROUT_API_BASE_URL || 'https://api.orderout.co').replace(/\/$/, '');
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/api/pos/restaurant/${encodeURIComponent(restaurant_id)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'api-key': apiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw new BadGatewayException('OrderOut did not respond');
    }
    const raw = await response.text();
    return { status: response.status, body: parseJsonObject(raw) };
  }

  async uploadMenu(
    restaurant_id: string,
    menu_id: string | null,
    body: unknown,
  ): Promise<{ status: number; body: Record<string, unknown>; menu_id: string | null }> {
    const apiKey = process.env.ORDEROUT_API_KEY?.trim();
    if (!apiKey) throw new InternalServerErrorException('ORDEROUT_API_KEY is not configured');
    const baseUrl = (process.env.ORDEROUT_API_BASE_URL || 'https://api.orderout.co').replace(/\/$/, '');
    const path = menu_id
      ? `/api/pos/restaurant/${encodeURIComponent(restaurant_id)}/menu/${encodeURIComponent(menu_id)}`
      : `/api/pos/restaurant/${encodeURIComponent(restaurant_id)}/menu`;
    let response: Response;
    try {
      response = await fetch(`${baseUrl}${path}`, {
        method: menu_id ? 'PUT' : 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json', 'api-key': apiKey },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(60000),
      });
    } catch {
      throw new BadGatewayException('OrderOut did not respond');
    }
    const raw = await response.text();
    return { status: response.status, body: parseJsonObject(raw), menu_id: readMenuId(raw) || menu_id };
  }

  async updatePosUuid(
    restaurant_id: string,
    pos_uuid: string,
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const apiKey = process.env.ORDEROUT_API_KEY?.trim();
    if (!apiKey) throw new InternalServerErrorException('ORDEROUT_API_KEY is not configured');
    const baseUrl = (process.env.ORDEROUT_API_BASE_URL || 'https://api.orderout.co').replace(/\/$/, '');
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/api/restaurants/${encodeURIComponent(restaurant_id)}/pos`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'api-key': apiKey },
        body: JSON.stringify({ pos_uuid }),
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw new BadGatewayException('OrderOut did not respond');
    }
    const raw = await response.text();
    return { status: response.status, body: parseJsonObject(raw) };
  }
}

function parseJsonObject(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : { value: parsed };
  } catch {
    return { raw };
  }
}

function readJsonId(raw: string, field: string): string | null {
  const match = raw.match(new RegExp(`"${field}"\\s*:\\s*"?(\\d+)"?`));
  return match?.[1] ?? null;
}

function readMenuId(raw: string): string | null {
  return raw.match(/"menu_id"\s*:\s*"?(\d+)"?/)?.[1]
    ?? raw.match(/"menu"\s*:\s*\{[\s\S]{0,400}?"id"\s*:\s*"?(\d+)"?/)?.[1]
    ?? raw.match(/^\s*\{[^{]*?"id"\s*:\s*"?(\d+)"?/)?.[1]
    ?? null;
}