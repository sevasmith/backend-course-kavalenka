import { UserDataEraserRegistry } from './user-data-eraser.registry';
import {
  PROFILE_PHOTO_ERASER,
  REQUIRED_USER_DATA_ERASERS,
  TRANSFORMATIONS_ERASER,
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

  it('requires the profile-photo and transformations erasers', () => {
    expect(REQUIRED_USER_DATA_ERASERS).toEqual([
      PROFILE_PHOTO_ERASER,
      TRANSFORMATIONS_ERASER,
    ]);
  });

  describe('missingRequired', () => {
    it('names the required erasers no module registered', () => {
      registry.register(eraser('profile_photo'));

      expect(
        registry.missingRequired(['profile_photo', 'transformations']),
      ).toEqual(['transformations']);
    });

    it('reports every required eraser as missing in an empty registry', () => {
      expect(registry.list()).toEqual([]);
      expect(registry.missingRequired()).toEqual([
        PROFILE_PHOTO_ERASER,
        TRANSFORMATIONS_ERASER,
      ]);
    });

    it('reports only the erasers that are still missing', () => {
      registry.register(eraser(TRANSFORMATIONS_ERASER));

      expect(registry.missingRequired()).toEqual([PROFILE_PHOTO_ERASER]);
    });

    it('does not count unknown erasers as required ones', () => {
      registry.register(eraser('other_module'));

      expect(registry.missingRequired()).toHaveLength(2);
    });

    it('is empty when every required eraser is registered', () => {
      registry.register(eraser(PROFILE_PHOTO_ERASER));
      registry.register(eraser(TRANSFORMATIONS_ERASER));

      expect(registry.missingRequired()).toEqual([]);
    });
  });
});
