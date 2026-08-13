import { IsInt, IsNotEmpty, Matches, Min } from 'class-validator';

const ID_PATTERN = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

export class AddInventoryDto {
  @Matches(ID_PATTERN)
  @IsNotEmpty()
  productId!: string;

  @Matches(ID_PATTERN)
  @IsNotEmpty()
  locationId!: string;

  @IsInt()
  @Min(0)
  stock!: number;
}
