import { ApiProperty } from '@nestjs/swagger';

import { UserProfileResponse } from './user-profile.dto';

/**
 * One page of `GET /admin/users`, for the OpenAPI document. The service
 * returns the `UserListPage` interface; this class only describes it, so
 * Swagger can read it at runtime. No `totalCount`: counting every match on
 * each page is a full scan (theory 1.7).
 */
export class UserListPageResponse {
  @ApiProperty({
    type: [UserProfileResponse],
    description:
      'At most `limit` safe profiles, in the requested order. May be empty.',
  })
  items: UserProfileResponse[];

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Opaque signed cursor of the next page; send it back as `cursor` with ' +
      'the same `limit`, `searchBy`, `q`, `status`, `sort` and `order`. ' +
      'Valid for 15 minutes from the first page. `null` on the last page.',
    example: 'eyJ2IjoxLCJraWQiOiJrMSJ9.c2lnbmF0dXJl',
  })
  nextCursor: string | null;
}
