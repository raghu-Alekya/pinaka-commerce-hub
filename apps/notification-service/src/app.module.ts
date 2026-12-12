import { Module } from '@nestjs/common';
import { AppController } from './app.controller';
import { MqttNotificationProvider } from './notifications/mqtt-notification.provider';
import { NotificationDispatcher } from './notifications/notification.dispatcher';
import { NOTIFICATION_PROVIDERS } from './notifications/notification.provider';
import { NotificationsController } from './notifications/notifications.controller';

@Module({
  imports: [],
  controllers: [AppController, NotificationsController],
  providers: [
    MqttNotificationProvider,
    {
      provide: NOTIFICATION_PROVIDERS,
      useFactory: (mqtt: MqttNotificationProvider): MqttNotificationProvider[] => [mqtt],
      inject: [MqttNotificationProvider],
    },
    NotificationDispatcher,
  ],
  exports: [NotificationDispatcher],
})
export class AppModule {}
