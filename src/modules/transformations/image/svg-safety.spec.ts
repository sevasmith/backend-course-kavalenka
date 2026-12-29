import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';

import { ImageFormatError } from './image-format-error';
import { sanitizeSvg } from './svg-safety';

const XMLNS = 'xmlns="http://www.w3.org/2000/svg"';

/** An `svg` root around `body`. */
function svg(body: string, attributes = ''): string {
  return `<svg ${XMLNS} width="20" height="20"${attributes}>${body}</svg>`;
}

async function clean(text: string): Promise<string> {
  const safe = await sanitizeSvg(Buffer.from(text));
  return safe.toBuffer().toString('utf8');
}

async function pixels(text: string | Buffer): Promise<Buffer> {
  return sharp(Buffer.from(text)).raw().toBuffer();
}

describe('sanitizeSvg', () => {
  describe('keeps a safe drawing', () => {
    it.each([
      [
        'shapes in their order: the last one is on top',
        svg(
          '<rect width="20" height="20" fill="red"/>' +
            '<circle cx="10" cy="10" r="8" fill="blue"/>' +
            '<rect x="5" y="5" width="9" height="9" fill="lime"/>',
        ),
      ],
      [
        'a gradient, a style sheet and a reused shape',
        `<?xml version="1.0" encoding="UTF-8"?><!-- editor -->` +
          svg(
            '<defs><linearGradient id="g"><stop offset="0" stop-color="red"/>' +
              '<stop offset="1" stop-color="blue"/></linearGradient>' +
              '<rect id="r" width="10" height="10"/></defs>' +
              '<style><![CDATA[ g > .a { fill: url(#g) } .b { fill: lime } ]]></style>' +
              `<g><rect class="a" width="20" height="10"/></g>` +
              `<use xlink:href="#r" y="10" class="b"/>` +
              `<use href="#r" x="10" y="10" style="fill:url('#g')"/>`,
            ' xmlns:xlink="http://www.w3.org/1999/xlink"',
          ),
      ],
    ])('%s', async (_, source) => {
      const before = await pixels(source);
      expect(new Set(before).size).toBeGreaterThan(1);

      expect((await pixels(await clean(source))).equals(before)).toBe(true);
    });

    it('text, its spaces and escaped characters', async () => {
      const body =
        '<text a="&quot;&lt;&amp;"> a &lt; b <tspan>ü ✓</tspan> </text>';
      expect(await clean(svg(body))).toContain(body);
    });
  });

  describe('removes', () => {
    it.each([
      ['a script', '<script>alert(1)</script>'],
      ['a script with a prefix', `<s:script xmlns:s="x">alert(1)</s:script>`],
      ['a script in another case', '<SCRIPT>alert(1)</SCRIPT>'],
      [
        'a deeply placed script',
        '<g><g><script href="https://evil.test/a.js">alert(1)</script></g></g>',
      ],
      [
        'foreignObject with everything in it',
        '<foreignObject><p>alert(1)</p></foreignObject>',
      ],
      [
        'XInclude',
        '<xi:include xmlns:xi="http://www.w3.org/2001/XInclude" href="alert(1)"/>',
      ],
    ])('%s', async (_, dangerous) => {
      const result = await clean(svg(`${dangerous}<path d="M0 0"/>`));
      expect(result).not.toMatch(/script|foreignObject|include|alert/i);
      // The rest of the drawing stays.
      expect(result).toContain('<path d="M0 0"/>');
    });

    it('event handlers, on the root too', async () => {
      const result = await clean(
        svg('<rect ONCLICK="a()" x="1" ev:onbegin="b()"/>', ' onload="c()"'),
      );
      expect(result).toContain('<rect x="1"/>');
      expect(result).not.toMatch(/on(load|click|begin)/i);
    });

    it.each([
      ['http', 'https://evil.test/a.png'],
      ['no scheme', '//evil.test/a.png'],
      ['file', 'file:///etc/passwd'],
      ['a relative path', '../secret.png'],
      ['another file with a fragment', 'other.svg#shape'],
      ['javascript', 'javascript:alert(1)'],
      ['escaped characters', '&#104;ttps://evil.test/a.png'],
      ['data', 'data:image/svg+xml;base64,PHN2Zy8+'],
    ])('a link: %s', async (_, link) => {
      const result = await clean(
        svg(
          `<image href="${link}" x="1"/><image xlink:href="${link}" x="2"/>` +
            `<a href="${link}"><path d="M0 0"/></a>`,
        ),
      );
      expect(result).toBe(
        svg('<image x="1"/><image x="2"/><a><path d="M0 0"/></a>'),
      );
    });

    it('xml:base, which would turn #id into an external link', async () => {
      expect(
        await clean(svg('<use href="#a"/>', ' xml:base="https://evil.test/"')),
      ).toBe(svg('<use href="#a"/>'));
    });

    it('a style sheet instruction before the root', async () => {
      expect(
        await clean(
          `<?xml-stylesheet href="https://evil.test/a.css"?>${svg('<g/>')}`,
        ),
      ).toBe(svg('<g/>'));
    });
  });

  describe('cleans CSS', () => {
    const style = async (css: string) =>
      /<style>([^]*)<\/style>|<style\/>/.exec(
        await clean(svg(`<style>${css}</style>`)),
      )?.[1] ?? '';

    it.each([
      [
        'url() keeps only #id',
        '.a{fill:url(#g)} .b{fill:url(https://evil.test/a)} .c{fill:red}',
        '.a{fill:url(#g)} .b{fill:none} .c{fill:red}',
      ],
      ['url() with spaces', '.a{fill:URL(  //evil.test  )}', '.a{fill:none}'],
      ['@import with a string', "@import 'a;b.css'; .a{x:y}", ' .a{x:y}'],
      ['@import with url()', '@IMPORT url(a.css) print; .a{x:y}', ' .a{x:y}'],
      [
        'a word split by a comment or CDATA',
        '@im<!-- -->port <![CDATA["a.css"]]>; .a{x:y}',
        ' .a{x:y}',
      ],
      ['an unfinished url(', '.a{fill:url(//evil.test', '.a{fill:none'],
      [
        '@import only mentioned in a comment',
        '/* no @import here */ .a{fill:red} .b{fill:blue}',
        '  .a{fill:red} .b{fill:blue}',
      ],
      [
        'a link only mentioned in a comment',
        '/* url(//evil.test */ .a{fill:red}',
        '  .a{fill:red}',
      ],
      ['an unfinished comment', '.a{x:y} /* @import "a.css"', '.a{x:y}  '],
      [
        'an @import between two comments',
        '/* a */@import "a.css";/* b */.a{x:y}',
        '  .a{x:y}',
      ],
      [
        'a comment does not glue two words into url(',
        '.a{fill:u/**/rl(//evil.test)} .b{fill:url(//evil.test)}',
        '.a{fill:u rl(//evil.test)} .b{fill:none}',
      ],
      [
        'a harmless comment',
        '/* red */ .a{fill:red}',
        '/* red */ .a{fill:red}',
      ],
      // Tricks: the whole style is dropped.
      ['an escaped url', '.a{fill:u\\72l(//evil.test)}', ''],
      ['an escaped @import', '@\\69 mport "a.css";', ''],
      ['a one-character escape', '.a{fill:ur\\l(//evil.test)}', ''],
      ['a url() hidden after a fake #', '.a{x:url(#url(//evil.test)}', ''],
      // A harmless escape changes nothing.
      [
        'an ordinary escape',
        '.a{font-family:\\41 rial}',
        '.a{font-family:\\41 rial}',
      ],
      ['an impossible character code', '.a{x:\\ffffff}', '.a{x:\\ffffff}'],
    ])('%s', async (_, css, expected) => {
      expect(await style(css)).toBe(expected);
    });

    it('does not touch an attribute that has no link', async () => {
      const source = svg('<g id="a/*b" aria-label="1 /* 2"/>');
      expect(await clean(source)).toBe(source);
    });

    it('in attributes too', async () => {
      expect(
        await clean(
          svg(
            '<g style="fill:url(//evil.test);x:y" mask="url(//evil.test#m)" filter="url(#f)"/>',
          ),
        ),
      ).toBe(svg('<g style="fill:none;x:y" mask="none" filter="url(#f)"/>'));
    });

    it('stays fast on a hostile 1 MB style', async () => {
      const started = Date.now();
      await style('url(" @import" url(# '.repeat(50_000));
      await style(`url(${' '.repeat(1_000_000)}`);
      expect(Date.now() - started).toBeLessThan(2000);
    });
  });

  describe('refuses with bad_request', () => {
    it.each<[string, string | Buffer]>([
      ['a DTD', `<!DOCTYPE svg>${svg('')}`],
      [
        'the ordinary SVG 1.1 DTD',
        `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">${svg('')}`,
      ],
      [
        'an external entity',
        `<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]>${svg('<text>&x;</text>')}`,
      ],
      ['an unknown entity', svg('<text>&x;</text>')],
      ['broken XML', `<svg ${XMLNS}><g></svg>`],
      ['an empty file', ''],
      ['two roots', svg('') + svg('')],
      ['another root', `<html>${svg('')}</html>`],
      [
        'invalid UTF-8',
        Buffer.from([0x3c, 0x73, 0x76, 0x67, 0xff, 0x2f, 0x3e]),
      ],
      ['very deep nesting', svg('<g>'.repeat(5000) + '</g>'.repeat(5000))],
    ])('%s', async (_, source) => {
      const error: unknown = await sanitizeSvg(Buffer.from(source)).catch(
        (thrown: unknown) => thrown,
      );
      expect(error).toBeInstanceOf(ImageFormatError);
      expect(error).toMatchObject({ code: 'bad_request' });
    });
  });

  /** The second barrier: sharp itself, given a file that was not cleaned. */
  describe('the renderer', () => {
    let server: Server;
    let dir: string;
    let requests: number;

    beforeEach(async () => {
      requests = 0;
      server = createServer((_request, response) => {
        requests += 1;
        response.end();
      });
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
      );
      dir = await mkdtemp(path.join(os.tmpdir(), 'svg-safety-'));
    });

    afterEach(async () => {
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    });

    it('loads no URL and no local file', async () => {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const file = path.join(dir, 'secret.svg');
      await writeFile(file, svg('<rect width="20" height="20" fill="red"/>'));

      const result = await pixels(
        svg(
          `<style>@import "${url}/a.css";</style>` +
            [`${url}/a.png`, `file://${file}`, file]
              .map((link) => `<image href="${link}" width="20" height="20"/>`)
              .join(''),
        ),
      );

      expect(result.every((byte) => byte === 0)).toBe(true);
      expect(requests).toBe(0);
    });
  });
});
