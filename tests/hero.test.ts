// Tests for the homepage Hero: the pure helpers in src/lib/hero.ts, the resume PDF file name staying in
// sync with scripts/cv/paths.js, and the built Hero in dist/index.html (skipped without a build; also run against
// dist-doodle/, tests/helpers/dist.ts).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { RESUME_BASENAME } from '../scripts/cv/paths.js';
import { UnknownNetworkError, heroContent, socialIcon } from '../src/lib/hero.ts';
import { getResume } from '../src/lib/resume.ts';
import { RESUME_PDF_FILENAME, RESUME_PDF_URL } from '../src/lib/resume-pdf.ts';
import { DIST, distSkip as skip } from './helpers/dist.ts';
import { withoutDoodle } from './helpers/doodle.ts';

const ROOT = path.join(import.meta.dirname, '..');
const validFixture = path.join(ROOT, 'tests', 'fixtures', 'resume-valid.yaml');
const html = skip ? '' : fs.readFileSync(path.join(DIST, 'index.html'), 'utf8');
// The Hero's own markup. On a doodle day the doodle sits in the profile row with its own script and style; its rules
// are in tests/doodles-dist.test.ts, so these tests check everything else.
const hero = withoutDoodle(html, DIST).match(/<section\b[^>]*\bdata-hero\b[^>]*>[\s\S]*?<\/section>/)?.[0] ?? '';

const decode = (text: string) =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))
    .replace(/&#x([\da-f]+);/gi, (_, code) => String.fromCharCode(parseInt(code, 16)))
    .replace(/&amp;/g, '&');
const textOf = (fragment: string) =>
  decode(fragment.replace(/<[^>]+>/g, ''))
    .replace(/\s+/g, ' ')
    .trim();
const attr = (tag: string, name: string) => {
  const value = tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1];
  return value === undefined ? undefined : decode(value);
};
const anchors = (fragment: string) => [...fragment.matchAll(/<a\b[^>]*>[\s\S]*?<\/a>/g)].map(([a]) => a);

// --- pure helpers ---

test('socialIcon maps GitHub and LinkedIn, ignoring case and spaces', () => {
  assert.equal(socialIcon('GitHub'), 'github');
  assert.equal(socialIcon('github'), 'github');
  assert.equal(socialIcon(' LinkedIn '), 'linkedin');
});

test('socialIcon fails for a network with no icon', () => {
  assert.throws(() => socialIcon('Mastodon'), UnknownNetworkError);
  assert.throws(() => socialIcon('Mastodon'), /No Hero icon for profile network "Mastodon"/);
});

test('heroContent takes name, label, tagline and profiles from the resume', () => {
  const resume = getResume(validFixture);
  assert.deepEqual(heroContent(resume), {
    name: 'Jane Example',
    title: 'Software Engineer',
    tagline: 'Example.',
    socials: [
      { network: 'LinkedIn', url: 'https://www.linkedin.com/in/jane-example', icon: 'linkedin' },
      { network: 'GitHub', url: 'https://github.com/jane-example', icon: 'github' },
    ],
  });
});

test('the real resume has an icon for every profile', () => {
  assert.doesNotThrow(() => heroContent(getResume()));
});

test('the download file name matches RESUME_BASENAME in scripts/cv/paths.js', () => {
  assert.equal(RESUME_PDF_FILENAME, `${RESUME_BASENAME}.pdf`);
  assert.equal(RESUME_PDF_URL, '/resume.pdf');
});

// --- the built Hero (dist/index.html) ---

test('the Hero is in the built homepage', { skip }, () => {
  assert.ok(hero, 'no <section data-hero> in dist/index.html');
});

test('the page has exactly one <h1>, the name, inside the Hero', { skip }, () => {
  const h1s = [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/g)];
  assert.equal(h1s.length, 1, `expected one <h1>, found ${h1s.length}`);
  assert.equal(textOf(h1s[0][1]), getResume().basics.name);
  assert.ok(hero.includes(h1s[0][0]), 'the <h1> is not in the Hero');
});

test('the title and tagline come from resume.yaml', { skip }, () => {
  const { label, tagline } = getResume().basics;
  const role = hero.match(/<p\b[^>]*data-hero-role[^>]*>([\s\S]*?)<\/p>/)?.[1];
  const line = hero.match(/<p\b[^>]*data-hero-tagline[^>]*>([\s\S]*?)<\/p>/)?.[1];
  assert.equal(textOf(role ?? ''), label);
  assert.equal(textOf(line ?? ''), tagline);
});

// The background layers, from the component source. tests/e2e/homepage.spec.ts checks the rendered pixels.
const heroSource = fs.readFileSync(path.join(ROOT, 'src', 'components', 'Hero.astro'), 'utf8');

test('the dot mask is transparent across the whole text column', () => {
  const stops = heroSource.match(/transparent calc\(50% - (\d+)px\),\s*transparent calc\(50% \+ (\d+)px\)/);
  assert.ok(stops, 'no transparent stops around the column in the dot mask');
  const column = Number(heroSource.match(/max-w-\[(\d+)px\]/)?.[1]);
  assert.equal(Number(stops[1]) * 2, column, 'left stop');
  assert.equal(Number(stops[2]) * 2, column, 'right stop');
});

test('the dots and the glow are separate layers, each turned on by its own class', () => {
  const classes = heroSource.match(/<section\b[^>]*\sclass="([^"]*)"/)?.[1].split(/\s+/) ?? [];
  assert.ok(classes.includes('hero-dots'), 'no hero-dots class');
  assert.ok(classes.includes('hero-glow'), 'no hero-glow class');
  assert.match(heroSource, /\.hero-dots::before\s*\{[^}]*var\(--hero-dot\)/);
  assert.match(heroSource, /\.hero-glow::after\s*\{[^}]*var\(--hero-glow\)/);
});

test('Download Resume links to /resume.pdf and downloads with the published file name', { skip }, () => {
  const link = anchors(hero).find((a) => textOf(a) === 'Download Resume');
  assert.ok(link, 'no "Download Resume" link');
  assert.equal(attr(link, 'href'), '/resume.pdf');
  assert.equal(attr(link, 'download'), `${RESUME_BASENAME}.pdf`);
});

test('Download Resume is the only accent-filled element in the Hero', { skip }, () => {
  const filled = [...hero.matchAll(/<[a-z]+\b[^>]*\sclass="([^"]*)"[^>]*>/g)].filter(([, cls]) =>
    cls.split(/\s+/).includes('bg-accent'),
  );
  assert.equal(filled.length, 1);
  assert.match(filled[0][0], /href="\/resume\.pdf"/);
});

test('View Projects links to /#projects', { skip }, () => {
  const link = anchors(hero).find((a) => textOf(a) === 'View Projects');
  assert.ok(link, 'no "View Projects" link');
  assert.equal(attr(link, 'href'), '/#projects');
});

test('the profile links match basics.profiles, in order, each with an aria-label', { skip }, () => {
  const links = anchors(hero).filter((a) => /\sdata-social="/.test(a));
  const { profiles } = getResume().basics;
  assert.deepEqual(
    links.map((a) => attr(a, 'href')),
    profiles.map((p) => p.url),
  );
  assert.deepEqual(
    links.map((a) => attr(a, 'aria-label')),
    profiles.map((p) => p.network),
  );
  for (const a of links) assert.match(a, /<svg\b[^>]*aria-hidden="true"/);
});

test(
  'the email icon is last in the profile row: aria-label "Email", no href, hidden until the script runs',
  {
    skip,
  },
  () => {
    const row = hero.match(/<ul\b[^>]*aria-label="Profiles"[^>]*>([\s\S]*?)<\/ul>/)?.[1] ?? '';
    const items = [...row.matchAll(/<li\b[^>]*>[\s\S]*?<\/li>/g)].map(([li]) => li);
    const last = items[items.length - 1] ?? '';
    assert.equal(items.length, getResume().basics.profiles.length + 1);
    assert.match(last, /^<li\b[^>]*\sdata-email-reveal\b[^>]*\shidden[\s>]/);
    const link = anchors(last)[0] ?? '';
    assert.match(link, /\sdata-email-link\b/);
    assert.equal(attr(link, 'aria-label'), 'Email');
    assert.equal(attr(link, 'href'), undefined);
    assert.doesNotMatch(link, /\sdata-social=/);
    assert.match(link, /<svg\b[^>]*aria-hidden="true"[^>]*data-icon="mail"/);
  },
);

test('the Hero ships no script, and any new-tab link has rel="noopener noreferrer"', { skip }, () => {
  assert.doesNotMatch(hero, /<script\b/);
  for (const a of anchors(hero).filter((a) => /\starget="_blank"/.test(a))) {
    assert.equal(attr(a, 'rel'), 'noopener noreferrer');
  }
});
