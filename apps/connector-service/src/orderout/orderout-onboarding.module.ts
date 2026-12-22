import { Module } from '@nestjs/common';
import { OrderoutClient } from './orderout.client';
import { OrderoutOnboardingController } from './orderout-onboarding.controller';
import { OrderoutOnboardingRepository } from './orderout-onboarding.repository';
import { OrderoutOnboardingService } from './orderout-onboarding.service';

@Module({
  controllers: [OrderoutOnboardingController],
  providers: [OrderoutOnboardingRepository, OrderoutOnboardingService, OrderoutClient],
})
export class OrderoutOnboardingModule {}