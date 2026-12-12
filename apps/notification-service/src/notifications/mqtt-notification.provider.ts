import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { connect, type MqttClient } from 'mqtt';
import type { NotificationProvider } from './notification.provider';
import {
  orderCreatedTopic,
  type OrderCreatedNotification,
} from './order-created.notification';

@Injectable()
export class MqttNotificationProvider implements NotificationProvider, OnModuleInit, OnModuleDestroy {
  readonly name = 'mqtt';
  private client: MqttClient | null = null;

  onModuleInit(): void {
    const url = process.env.MQTT_URL?.trim();
    if (!url) {
      console.log('[mqtt] MQTT_URL is not set, order notifications will not be published');
      return;
    }
    const username = process.env.MQTT_USERNAME?.trim();
    const client = connect(url, {
      clientId: process.env.MQTT_CLIENT_ID?.trim() || 'pch-notification-service',
      protocolVersion: 4,
      clean: true,
      reconnectPeriod: 1000,
      connectTimeout: 30_000,
      username: username || undefined,
      password: username ? process.env.MQTT_PASSWORD ?? '' : undefined,
    });
    client.on('connect', () => console.log(`[mqtt] connected ${brokerLabel(url)}`));
    client.on('reconnect', () => console.log('[mqtt] reconnecting'));
    client.on('offline', () => console.log('[mqtt] offline'));
    client.on('error', (error) => console.error(`[mqtt] ${error.message}`));
    this.client = client;
  }

  async onModuleDestroy(): Promise<void> {
    const client = this.client;
    this.client = null;
    if (!client) return;
    await new Promise<void>((resolve) => {
      client.end(false, {}, () => resolve());
    });
  }

  async publishOrderCreated(notification: OrderCreatedNotification): Promise<void> {
    const client = this.client;
    if (!client) {
      console.error('[mqtt] publish skipped, client is not configured');
      return;
    }
    const topic = orderCreatedTopic(notification);
    const payload = JSON.stringify({
      event: notification.event,
      order_id: notification.order_id,
      merchant_id: notification.merchant_id,
      store_id: notification.store_id,
      source: notification.source,
      timestamp: notification.timestamp,
    });
    await new Promise<void>((resolve, reject) => {
      client.publish(topic, payload, { qos: 1 }, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    console.log(`[mqtt] published ${topic} order=${notification.order_id}`);
  }
}

function brokerLabel(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.username = '';
    parsed.password = '';
    return parsed.toString();
  } catch {
    return 'configured broker';
  }
}
