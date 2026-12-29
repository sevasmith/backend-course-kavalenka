import { ApiProperty } from '@nestjs/swagger';

import { IsUserEmail } from '@/modules/users/dto/user-fields';

/**
 * The email is normalized the same way as in `RegisterDto`, so it matches the
 * stored address.
 */
export class ResendRegistrationDto {
  @ApiProperty({
    format: 'email',
    maxLength: 254,
    example: 'user@example.com',
    description: 'Trimmed and lowercased before validation.',
  })
  @IsUserEmail()
  email: string;
}
