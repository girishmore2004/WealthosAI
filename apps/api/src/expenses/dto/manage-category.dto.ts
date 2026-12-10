import { IsBoolean, IsIn, IsOptional, IsString, MaxLength, MinLength } from "class-validator";
import { Transform } from "class-transformer";

// PATCH /categories/:id — rename a personal category and/or switch it between Need and Want.
export class UpdateCategoryDto {
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @MinLength(1)
  @MaxLength(60)
  name!: string;

  @IsOptional()
  @IsIn(["NEED", "WANT"])
  type?: "NEED" | "WANT";
}

// POST /categories/:id/archive — hide (true) or show (false) a personal category.
export class ArchiveCategoryDto {
  @IsBoolean()
  archived!: boolean;
}

// POST /categories/:id/merge — move every expense into another category.
export class MergeCategoryDto {
  @IsString()
  intoCategoryId!: string;
}
