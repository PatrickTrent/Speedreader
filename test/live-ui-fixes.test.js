import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { creditLabel } from '../lib/display-balance.js';

const read = (file) => fs.readFileSync(path.resolve(file), 'utf8');

test('header credit label uses singular only for exactly one credit', () => {
  assert.equal(creditLabel(0), '0 Credits');
  assert.equal(creditLabel(1), '1 Credit');
  assert.equal(creditLabel(2), '2 Credits');
  assert.equal(creditLabel(5), '5 Credits');
  assert.equal(creditLabel(50), '50 Credits');
  assert.equal(creditLabel(null), '… Credits');

  const app = read('App.tsx');
  const headerStart = app.indexOf('<header');
  const header = app.slice(headerStart, app.indexOf('</header>', headerStart));
  assert.ok(header.length > 0, 'Header component found');
  assert.match(header, /<span className="text-amber-400 font-black text-\[10px\] md:text-xs uppercase">\{creditLabel\(credits\)\}<\/span>/);
});

test('decorative icon in the upload box does not block the clear button', () => {
  const app = read('App.tsx');
  const start = app.indexOf('<div id="upload"');
  assert.ok(start >= 0);
  const end = app.indexOf('{summaryResult && (', start);
  const upload = app.slice(start, end);

  const decoration = upload.match(/<div\b[^>]*>\s*<BrainCircuit size=\{80\} \/>\s*<\/div>/);
  assert.ok(decoration, 'decorative icon found');
  const classes = decoration[0].match(/className="([^"]*)"/)[1].split(/\s+/);
  assert.ok(classes.includes('pointer-events-none'), 'decorative icon ignores pointer events');
  assert.match(decoration[0], /aria-hidden="true"/);

  const button = upload.match(/<button\b[^>]*onClick=\{resetReader\}[^>]*>✕<\/button>/);
  assert.ok(button, 'clear button found');
  const buttonClasses = button[0].match(/className="([^"]*)"/)[1].split(/\s+/);
  assert.ok(buttonClasses.includes('relative') && buttonClasses.includes('z-10'), 'clear button is stacked above the decoration');
  assert.ok(!buttonClasses.includes('pointer-events-none'));

  const css = read('public/tw.css');
  assert.match(css, /\.pointer-events-none\{pointer-events:none\}/);
});
