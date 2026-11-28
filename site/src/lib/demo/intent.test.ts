/// <reference types="bun" />
import { describe, expect, test } from 'bun:test';
import { inline, intentOf, SUGGESTIONS, titleOf } from './intent';

describe('intentOf', () => {
	test('every suggestion plays its own script', () => {
		for (const s of SUGGESTIONS) expect(intentOf(s.text)).toEqual({ kind: 'scripted', script: s.script });
	});
	test('loose wording still finds the scripts', () => {
		expect(intentOf('any good cafes around?')).toEqual({ kind: 'scripted', script: 'cafes' });
		expect(intentOf('delete old installers pls')).toEqual({ kind: 'scripted', script: 'downloads' });
		expect(intentOf('how do I turn on nightlight')).toEqual({ kind: 'scripted', script: 'nightlight' });
		expect(intentOf('write a thank you note to my landlord')).toEqual({ kind: 'scripted', script: 'email' });
	});
	test('other messages go to the bot that would take them', () => {
		expect(intentOf('How do I change my wallpaper?')).toEqual({ kind: 'freeform', bot: 'otto', teach: true });
		expect(intentOf('Rename the photos on my desktop by date')).toEqual({ kind: 'freeform', bot: 'otto', teach: false });
		expect(intentOf('Write a cover letter for this job')).toEqual({ kind: 'freeform', bot: 'quill', teach: false });
		expect(intentOf('Find flights to Lisbon in March')).toEqual({ kind: 'freeform', bot: 'scout', teach: false });
		expect(intentOf("what's 15% of 80?")).toEqual({ kind: 'freeform', bot: 'tomo', teach: false });
		expect(intentOf('hi')).toEqual({ kind: 'freeform', bot: 'tomo', teach: false });
		expect(intentOf('')).toEqual({ kind: 'freeform', bot: 'tomo', teach: false });
	});
});

test('titleOf keeps the first words', () => {
	expect(titleOf('find flights to lisbon in march please')).toBe('Find flights to lisbon in march…');
	expect(titleOf('rename my photos.')).toBe('Rename my photos');
});

describe('inline', () => {
	test('bold and escaping', () => {
		expect(inline('**Leaf & Ladder** is <quiet>')).toBe('<strong>Leaf &amp; Ladder</strong> is &lt;quiet&gt;');
	});
	test('an unclosed marker mid-stream never shows', () => {
		expect(inline('Scout found them: **Leaf')).toBe('Scout found them: Leaf');
		expect(inline('Scout found them: *')).toBe('Scout found them: ');
		expect(inline('Scout found them: **')).toBe('Scout found them: ');
	});
});
