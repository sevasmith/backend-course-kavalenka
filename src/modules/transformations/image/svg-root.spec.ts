import { startsWithSvgRoot } from './svg-root';

describe('startsWithSvgRoot', () => {
  it.each([
    ['a plain root', '<svg xmlns="http://www.w3.org/2000/svg"></svg>'],
    ['an empty root', '<svg/>'],
    ['a line break after the name', '<svg\n  width="10">'],
    ['a namespace prefix', '<svg:svg xmlns:svg="http://www.w3.org/2000/svg"/>'],
    ['a BOM', '﻿<svg/>'],
    [
      'a declaration and comments',
      '<?xml version="1.0"?>\n<!-- Made by an editor -->\n<!-- <html> --><svg>',
    ],
    // Refused later with 400 (task 6), not here with 415.
    [
      'a DTD for svg',
      '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x"><svg/>',
    ],
    ['a DTD with entities', '<!DOCTYPE svg [<!ENTITY a "b">]><svg/>'],
  ])('accepts %s', (_name, text) => {
    expect(startsWithSvgRoot(text)).toBe(true);
  });

  it.each([
    ['an empty text', ''],
    ['other XML', '<?xml version="1.0"?><note/>'],
    ['HTML with an svg inside', '<!DOCTYPE html><html><svg/></html>'],
    ['text before the root', 'hello <svg/>'],
    ['a longer name', '<svgfoo/>'],
    ['another case', '<SVG/>'],
    ['an svg only in a comment', '<!-- <svg/> -->'],
    ['a comment that never ends', '<!-- <svg/>'],
  ])('refuses %s', (_name, text) => {
    expect(startsWithSvgRoot(text)).toBe(false);
  });
});
