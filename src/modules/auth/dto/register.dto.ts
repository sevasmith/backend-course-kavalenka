import { ApiProperty } from '@nestjs/swagger';
import { IsString, Matches, MaxLength, MinLength } from 'class-validator';

import { IsUserEmail } from '@/modules/users/dto/user-fields';

export class RegisterDto {
  @ApiProperty({
    format: 'email',
    maxLength: 254,
    example: 'user@example.com',
    description: 'Trimmed and lowercased before validation.',
  })
  @IsUserEmail()
  email: string;

  @ApiProperty({
    minLength: 8,
    maxLength: 128,
    example: 'secret12',
    description: 'At least one letter (any alphabet) and one digit.',
  })
  @IsString()
  @MinLength(8)
  @MaxLength(128)
  @Matches(/\p{L}/u, { message: 'password must contain at least one letter' })
  @Matches(/\d/, { message: 'password must contain at least one digit' })
  password: string;
}
