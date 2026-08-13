import { IsArray, IsBoolean, IsInt, IsNotEmpty, IsOptional, IsString, Min } from 'class-validator';
export class CreateLocationDto {
  @IsString() @IsNotEmpty() name!: string;
  @IsString() @IsNotEmpty() city!: string;
  @IsString() @IsNotEmpty() state!: string;
  @IsInt() @Min(0) @IsOptional() priority = 100;
  @IsArray() @IsString({ each: true }) @IsOptional() servicePincodes: string[] = [];
  @IsBoolean() @IsOptional() active = true;
}
