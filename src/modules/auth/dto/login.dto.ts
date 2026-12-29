import { ApiProperty } from '@nestjs/swagger';
import { IsString, MaxLength, MinLength } from 'class-validator';

import { IsUserEmail } from '@/modules/users/dto/user-fields';

/**
 * The email is normalized the same way as in `RegisterDto`, so it matches the
 * stored address. The password is checked, not set: no strength rules and no
 * trimming, every character counts.
 */
export class LoginDto {
  @ApiProperty({
    format: 'email',
    maxLength: 254,
    example: 'user@example.com',
    description: 'Trimmed and lowercased before validation.',
  })
  @IsUserEmail()
  email: string;

  @ApiProperty({
    minLength: 1,
    maxLength: 128,
    example: 'secret12',
    description: 'Checked as sent: never trimmed.',
  })
  // The upper bound matches registration: a longer password can never match,
  // and it keeps a huge body from reaching the expensive hash check.
  @IsString()
  @MinLength(1)
  @MaxLength(128)
  password: string;
}
