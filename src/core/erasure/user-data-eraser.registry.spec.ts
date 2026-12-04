import { UserDataEraserRegistry } from './user-data-eraser.registry';
import {
  PROFILE_PHOTO_ERASER,
  REQUIRED_USER_DATA_ERASERS,
} from './user-data-eraser.types';
import type { UserDataEraser } from './user-data-eraser.types';

function eraser(name: string): UserDataEraser {
  return {
    name,
    eraseUserData: jest.fn().mockResolvedValue({ outcome: 'succeeded' }),
  };
}

describe('UserDataEraserRegistry', () => {
  let registry: UserDataEraserRegistry;

  beforeEach(() => {
    registry = new UserDataEraserRegistry();
  });

  it('lists the erasers in registration order', () => {
    const photo = eraser('profile_photo');
    const files = eraser('transformations');
    const notes = eraser('a_notes');

    registry.register(photo);
    registry.register(files);
    registry.register(notes);

    expect(registry.list()).toEqual([photo, files, notes]);
  });

  it('rejects a second eraser with the same name', () => {
    registry.register(eraser('profile_photo'));

    expect(() => registry.register(eraser('profile_photo'))).toThrow(
      'already registered',
    );
    expect(registry.list()).toHaveLength(1);
  });

  it('returns a copy, so a caller cannot change the registry', () => {
    registry.register(eraser('profile_photo'));

    registry.list().pop();

    expect(registry.list()).toHaveLength(1);
  });

  it('requires the profile-photo eraser', () => {
    expect(REQUIRED_USER_DATA_ERASERS).toContain(PROFILE_PHOTO_ERASER);
  });

  describe('missingRequired', () => {
    it('names the required erasers no module registered', () => {
      registry.register(eraser('profile_photo'));

      expect(
        registry.missingRequired(['profile_photo', 'transformations']),
      ).toEqual(['transformations']);
    });

    it('reports the profile-photo eraser as missing in an empty registry', () => {
      expect(registry.list()).toEqual([]);
      expect(registry.missingRequired()).toEqual([PROFILE_PHOTO_ERASER]);
    });

    it('does not count other erasers as the required one', () => {
      registry.register(eraser('transformations'));

      expect(registry.missingRequired()).toEqual([PROFILE_PHOTO_ERASER]);
    });

    it('is empty when every required eraser is registered', () => {
      registry.register(eraser(PROFILE_PHOTO_ERASER));

      expect(registry.missingRequired()).toEqual([]);
    });
  });
});
