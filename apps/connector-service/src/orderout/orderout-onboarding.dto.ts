import { IsEmail, IsNotEmpty, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

/** Body sent to OrderOut. Property names match that API. */
export class OrderoutOnboardingRequestDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(255)
  account_name!: string;

  @IsEmail()
  @MaxLength(255)
  account_manager_email!: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  account_manager_firstname?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  account_manager_lastname?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  account_manager_phone?: string;

  @IsOptional()
  @IsEmail()
  @MaxLength(255)
  restaurant_manager_email?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  restaurant_manager_firstname?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  restaurant_manager_lastname?: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  restaurant_manager_phone?: string;

  @IsString()
  @IsNotEmpty()
  restaurant_address_street!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  restaurant_address_city!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  restaurant_address_state!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(30)
  restaurant_address_zipcode!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(100)
  restaurant_address_country!: string;

  @IsUUID()
  pos_uuid!: string;
}

export class OrderoutOnboardingResponseDto {
  success!: boolean;
  merchant_id!: string;
  store_id!: string;
  orderout_account_id!: string;
  orderout_restaurant_id!: string;
  already_onboarded!: boolean;
}