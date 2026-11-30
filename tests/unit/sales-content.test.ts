import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { SignJWT } from 'jose';

import { buildPayload, repContent, CONTENT_VERSION } from '../../api/_content/index.ts';
import { isViewableDocument, resolveLinkTarget } from '../../src/lib/portalLinks.ts';
import { resources } from '../../src/data/downloads.ts';
import { buildSearchIndex, searchPortal } from '../../src/lib/salesSearch.ts';
import { MANAGER_CANARIES } from '../../api/_content/manager.ts';
import {
  SALES_COOKIE,
  clearedAdminCookie,
  clearedCookie,
  roleForPassword,
  sessionCookie,
  signSalesToken,
  verifySalesRequest,
} from '../../api/_lib/salesAuth.ts';

/**
 * Unit tests for the sales portal content contract.
 *
 * Run with:  npm run test:unit
 *
 * Two things are being protected here. First, referential integrity — a broken
 * cross-reference means a rep taps a link at a booth and lands nowhere. Second,
 * and much more important, the rep/manager boundary: the sales pack is explicit
 * that five documents are "never given to a rep", and the only assertion that
 * really matters in this file is that the rep payload cannot contain them.
 */

describe('answer key integrity', () => {
  it('has unique entry ids', () => {
    const ids = repContent.answerKey.map((entry) => entry.id);
    assert.equal(new Set(ids).size, ids.length, 'duplicate answer key ids');
  });

  it('resolves every sectionId to a declared section', () => {
    const sectionIds = new Set(repContent.answerKeySections.map((section) => section.id));
    for (const entry of repContent.answerKey) {
      assert.ok(
        sectionIds.has(entry.sectionId),
        `${entry.id} references unknown section "${entry.sectionId}"`
      );
    }
  });

  it('gives every entry a non-empty question and answer', () => {
    for (const entry of repContent.answerKey) {
      assert.ok(entry.question.trim().length > 0, `${entry.id} has no question`);
      assert.ok(entry.answer.trim().length > 0, `${entry.id} has no answer`);
    }
  });

  it('gives every provisional entry a parseable expiry', () => {
    const provisional = repContent.answerKey.filter((entry) => entry.status === 'provisional');
    assert.ok(provisional.length > 0, 'expected at least one provisional ruling');

    for (const entry of provisional) {
      assert.ok(entry.expiresOn, `${entry.id} is provisional but has no expiresOn`);
      assert.ok(
        Number.isFinite(Date.parse(entry.expiresOn as string)),
        `${entry.id} has an unparseable expiresOn: ${entry.expiresOn}`
      );
    }
  });

  it('gives every blocked entry a verbatim deflection to say', () => {
    const blocked = repContent.answerKey.filter((entry) => entry.status === 'blocked');
    assert.ok(blocked.length > 0, 'expected at least one blocked ruling');

    for (const entry of blocked) {
      // A blocked row IS the script. An empty one would leave a rep improvising
      // exactly where improvising is most expensive.
      assert.ok(entry.answer.trim().length > 20, `${entry.id} is blocked but has no deflection`);
    }
  });

  it('resolves every neverSayIds reference', () => {
    const neverSayIds = new Set(repContent.neverSay.map((row) => row.id));
    for (const entry of repContent.answerKey) {
      for (const id of entry.neverSayIds ?? []) {
        assert.ok(neverSayIds.has(id), `${entry.id} references unknown never-say "${id}"`);
      }
    }
  });
});

describe('hardware facts', () => {
  // Corrected 2026-08-07: we do not use Blum. It had been stated on three of
  // the four lines, sourced from the 2026 spec of record, and it reached the
  // printed handbook and field card before anyone caught it. This test is the
  // guard against it coming back the next time someone syncs from that spec.
  const BLUM = /\bblum\b/i;

  it('names no hinge brand other than DTC in customer-facing copy', () => {
    for (const line of repContent.productLines) {
      const text = [line.positioning, line.doors, line.slide, ...line.bestFor].join(' ');
      assert.ok(!BLUM.test(text), `product line "${line.name}" still mentions Blum`);
    }

    assert.ok(!BLUM.test(repContent.hardware.hinges), 'hardware.hinges mentions Blum');
    assert.ok(!BLUM.test(repContent.hardware.slides), 'hardware.slides mentions Blum');
    assert.ok(!BLUM.test(repContent.hardware.partners), 'hardware.partners still lists Blum');
  });

  it('states DTC as the hinge on every Style', () => {
    // Ruled 2026-10-23 (Answer Key v1.5): the ranges are "Styles", not "lines".
    assert.match(repContent.hardware.hinges, /DTC/);
    assert.match(repContent.hardware.hinges, /every Style/i);
  });

  it('mentions Blum only where it is being warned against', () => {
    // Two places may legitimately say it: the never-say row and the coaching
    // note on the hardware answer. Anywhere else is a leak of the old claim.
    const offenders: string[] = [];

    for (const entry of repContent.answerKey) {
      if (BLUM.test(entry.answer)) offenders.push(`${entry.id}.answer`);
    }
    for (const objection of repContent.objections) {
      if (BLUM.test(objection.response.join(' '))) offenders.push(`${objection.id}.response`);
    }
    for (const pitch of repContent.pitches) {
      if (BLUM.test(pitch.script.join(' '))) offenders.push(`${pitch.id}.script`);
    }

    assert.deepEqual(offenders, [], `Blum still appears in: ${offenders.join(', ')}`);
  });

  it('sets the slide by box depth, never by Style, with no per-Style ladder', () => {
    // Answer Key v1.1: the slides do not ladder. The portal previously had
    // DTC undermount / KV GS4270 / KV 8450FM across the four lines, which was
    // the same error as Blum in a different column. Ruled 2026-10-23 (v1.5):
    // the slide follows the box depth (DTC undermount on 21" and 24" deep
    // boxes, KV 8450FM elsewhere), so it still never varies by Style.
    assert.match(repContent.hardware.slides, /8450FM/);
    assert.match(repContent.hardware.slides, /by box depth, never by Style/i);

    for (const line of repContent.productLines) {
      const serialised = JSON.stringify(line);
      assert.ok(
        !/GS4270|8450|undermount/i.test(serialised),
        `product line "${line.name}" still carries per-line slide detail`
      );
    }
  });

  it('gives every line a finish collection and décor count summing to 142', () => {
    for (const line of repContent.productLines) {
      assert.ok(line.collections.trim().length > 0, `${line.name} has no collections`);
      assert.ok(line.decors > 0, `${line.name} has no décor count`);
    }
    const total = repContent.productLines.reduce((sum, line) => sum + line.decors, 0);
    assert.equal(total, 142, 'the four lines should account for all 142 décors');
  });

  it('keeps blum searchable so a rep who remembers it finds the correction', () => {
    const hardwareAnswer = repContent.answerKey.find((entry) => entry.id === 'ak-03-02');
    assert.ok(hardwareAnswer, 'ak-03-02 is missing');
    assert.ok(
      (hardwareAnswer.aliases ?? []).some((alias) => BLUM.test(alias)),
      'searching "blum" must surface the hardware correction'
    );
  });
});

describe('Answer Key v1.4 pricing', () => {
  it('lets a rep quote a ballpark, with the four conditions attached', () => {
    // v1.4 closed the biggest gap in the pack. Before it, a rep asked "roughly
    // what does a kitchen run?" had nothing to say.
    assert.equal(repContent.pricing.rates.length, 5);
    assert.equal(repContent.pricing.conditions.length, 4);
    assert.ok(repContent.pricing.examples.length > 0);

    const kitchen = repContent.pricing.rates.find((r) => r.room === 'Kitchen');
    assert.equal(kitchen?.semiCustom, '$215 / LF');
    assert.equal(kitchen?.custom, '$375 / LF');
  });

  it('matches the rates published on the public pricing page', () => {
    // If these drift, a customer reads one number on the site and hears another
    // from a rep — the exact failure the Answer Key exists to prevent.
    const expected: Record<string, [string, string]> = {
      Kitchen: ['$215 / LF', '$375 / LF'],
      Garage: ['$215 / LF', '$375 / LF'],
      'Home office': ['$190 / LF', '$340 / LF'],
      Closet: ['$165 / LF', '$315 / LF'],
      Bathroom: ['$130 / LF', '$225 / LF'],
    };
    for (const rate of repContent.pricing.rates) {
      const want = expected[rate.room];
      assert.ok(want, `unexpected room in the rate table: ${rate.room}`);
      assert.deepEqual([rate.semiCustom, rate.custom], want, `${rate.room} rate drifted`);
    }
  });

  it('amends the price-from-memory rule rather than contradicting it', () => {
    // It used to read "never, ever". A rule a rep knows to be wrong is a rule
    // they stop trusting.
    const rule = repContent.neverSay.find((row) => row.id === 'ns-price-from-memory');
    assert.ok(rule, 'the price-from-memory rule is missing');
    assert.match(rule.neverSay, /exception/i);
    assert.match(rule.sayInstead, /ballpark/i);
  });

  it('maps semi-custom onto Essential and Signature', () => {
    // Ruled 2026-08-07, resolving what v1.4 left BLOCKED.
    const row = repContent.answerKey.find((entry) => entry.id === 'ak-05-01e');
    assert.equal(row?.status, 'ruled');
    assert.match(row?.answer ?? '', /Essential and Signature/);
  });

  it('treats the rate table as a floor, not a ceiling', () => {
    // The consequential half. A rep reading the table as a band will
    // under-quote a Reserve or Atelier kitchen, and there is no published rate
    // for those to extrapolate from.
    assert.match(repContent.pricing.anchoredOn, /Essential/);
    assert.match(repContent.pricing.aboveTheTable, /Reserve and Atelier/);
    assert.match(repContent.pricing.aboveTheTable, /ABOVE|above/);

    const premium = repContent.answerKey.find((entry) => entry.id === 'ak-05-01f');
    assert.ok(premium, 'the Reserve/Atelier pricing row is missing');
    assert.match(premium.answer, /above/i);
    // It must not carry a number of its own.
    assert.ok(!/\$\d/.test(premium.answer), 'the Reserve/Atelier answer must not quote a figure');
  });

  it('keeps ballparks out of writing', () => {
    assert.match(repContent.pricing.neverInWriting, /spoken/i);
    const row = repContent.answerKey.find((entry) => entry.id === 'ak-05-01d');
    assert.match(row?.answer ?? '', /^No\./);
  });
});

describe('Answer Key v1.3 rulings', () => {
  it('is stamped at v1.4 or later', () => {
    assert.match(repContent.version, /v1\.[4-9]|v[2-9]/);
  });

  it('says we manufacture frameless but sell a stocked framed line', () => {
    // v1.2. The old flat "we build frameless only" walked away from customers
    // we can actually serve.
    const sells = repContent.answerKey.find((entry) => entry.id === 'ak-02-02b');
    assert.ok(sells, 'the "do you sell framed" row is missing');
    assert.match(sells.answer, /stocked RTA framed line/i);

    const builds = repContent.answerKey.find((entry) => entry.id === 'ak-02-02');
    assert.ok(builds, 'the "do you make framed" row is missing');
    assert.match(builds.answer, /manufacture frameless only/i);

    // Everything specific about the framed line is blocked — no stock sheet.
    const specifics = repContent.answerKey.find((entry) => entry.id === 'ak-02-02d');
    assert.equal(specifics?.status, 'blocked');
  });

  it('never claims a closet is plywood or "same materials as the kitchens"', () => {
    // v1.3. That sentence was on the printed field card and implied a plywood
    // closet carcass at no extra cost.
    assert.match(repContent.closets.sayThis, /different board/i);

    const neverSayIds = new Set(repContent.neverSay.map((row) => row.id));
    assert.ok(neverSayIds.has('ns-closet-plywood'), 'the closet-plywood never-say is missing');

    // The phrase may appear where it is being warned against — the never-say
    // row and a provenance note. It must not appear in anything a rep says.
    const retired = /same materials as the kitchens/i;
    const spoken = [
      ...repContent.answerKey.map((entry) => entry.answer),
      ...repContent.objections.flatMap((objection) => objection.response),
      ...repContent.pitches.flatMap((pitch) => pitch.script),
      repContent.closets.core,
      repContent.closets.sayThis,
      repContent.closets.plywoodOption,
    ];
    for (const line of spoken) {
      assert.ok(!retired.test(line), `retired closet claim is back in: "${line.slice(0, 60)}…"`);
    }
  });

  it('carries the six-way hinge claim as provisional, not ruled', () => {
    // It is PROVISIONAL because the part number's spec sheet is still missing,
    // not because the claim is doubted.
    const sixWay = repContent.answerKey.find((entry) => entry.id === 'ak-03-02c');
    assert.ok(sixWay, 'the six-way adjustable row is missing');
    assert.equal(sixWay.status, 'provisional');
    assert.ok(sixWay.expiresOn, 'a provisional ruling needs an expiry');
  });

  it('sends reps to our own downloads page, not a Drive folder', () => {
    // Damian's call: brochures live on yudezign.com so a rep can send a link
    // rather than a Drive share, and the price list is not linked at all until
    // it is in the portal.
    const serialised = JSON.stringify(repContent);
    assert.ok(
      !/drive\.google\.com/i.test(serialised),
      'a Google Drive link is back in the rep payload'
    );
    assert.ok(!/kortex/i.test(serialised), 'the Kortex link is back in the rep payload');

    const brochures = repContent.library.documents.find((link) =>
      link.label.startsWith('Brochures')
    );
    assert.equal(brochures?.href, '/downloads');
  });

  it('hosts the deck and handout on the site', () => {
    const hrefs = repContent.library.training.map((link) => link.href);
    assert.ok(hrefs.includes('/sales-training/deck'), 'the deck is not linked');
    assert.ok(hrefs.includes('/sales-training/guide.pdf'), 'the PDF handout is not linked');
    // PDF only — the HTML variant confused which format you were opening.
    assert.ok(
      !hrefs.includes('/sales-training/guide'),
      'the HTML lesson guide is linked again alongside the PDF'
    );

    // The printed pack, as PDFs.
    const pack = repContent.library.repPack.map((link) => link.href);
    for (const doc of ['rep-handbook', 'field-card', 'brief', 'discovery-sheet']) {
      assert.ok(
        pack.includes(`/sales-training/docs/${doc}.pdf`),
        `${doc}.pdf is not linked from the portal`
      );
    }
    for (const href of hrefs) {
      assert.ok(href.startsWith('/sales-training/'), `unexpected training href: ${href}`);
      // cleanUrls 308-redirects .html, so linking it costs a needless round trip.
      assert.ok(!href.endsWith('.html'), `${href} should drop the .html extension`);
    }
  });
});

describe('search', () => {
  const index = buildSearchIndex(repContent);
  const top = (query: string, n = 5) =>
    searchPortal(index, query, n).map((result) => result.title.toLowerCase());

  it('reaches content that used to be unsearchable', () => {
    // Each of these lives outside the collections the index originally walked,
    // so every one of them returned nothing.
    const probes: Array<[string, RegExp]> = [
      ['gola', /gola/],
      ['j-pull', /j-pull/],
      ['closet made of', /closet/],
      ['six way adjustable', /hinge|hardware/],
      ['damage', /claim|damage|escalat/],
      ['ballpark', /ballpark|price|cost|linear/],
      ['walk-in closet', /closet/],
      ['apartment owner', /apartment/],
    ];

    for (const [query, expected] of probes) {
      const hits = top(query);
      assert.ok(hits.length > 0, `"${query}" returned nothing`);
      assert.ok(
        hits.some((title) => expected.test(title)),
        `"${query}" did not surface anything matching ${expected} — got: ${hits.join(' | ')}`
      );
    }
  });

  it('forgives a typo', () => {
    for (const [typo, expected] of [
      ['warrenty', /warranty/],
      ['delivary', /deliver|delivery/],
      ['dimensons', /base|wall|tall|bath|dimension/],
    ] as Array<[string, RegExp]>) {
      const hits = top(typo);
      assert.ok(hits.length > 0, `"${typo}" returned nothing`);
      assert.ok(
        hits.some((title) => expected.test(title)),
        `"${typo}" did not recover — got: ${hits.join(' | ')}`
      );
    }
  });

  it('ranks an exact match above a fuzzy one', () => {
    // The ordering guarantee that makes typo tolerance safe: a correctly
    // spelled query behaves exactly as it did before.
    const results = searchPortal(index, 'deposit', 10);
    assert.ok(results.length > 0);
    assert.match(results[0].title.toLowerCase(), /deposit/);
  });

  it('narrows rather than widens on a second word', () => {
    const one = searchPortal(index, 'closet', 50).length;
    const two = searchPortal(index, 'closet plywood', 50).length;
    assert.ok(two <= one, 'adding a word should not return more results');
    assert.ok(two > 0, 'a reasonable two-word query should still find something');
  });

  it('puts blocked answers near the top when they are relevant', () => {
    const results = searchPortal(index, 'warranty', 6);
    assert.ok(
      results.slice(0, 3).some((r) => r.status === 'blocked'),
      'the blocked warranty deflection should rank in the top three'
    );
  });

  it('ignores a query too short to mean anything', () => {
    assert.deepEqual(searchPortal(index, 'a'), []);
    assert.deepEqual(searchPortal(index, ' '), []);
  });
});

describe('link routing', () => {
  // Regression. Every path below starts with "/", and treating that as "this is
  // a React route" rendered a blank page for the assets and broke the back
  // button, because the router has no route for a .pdf.
  it('sends SPA routes to the router', () => {
    for (const href of ['/finishes', '/downloads', '/sales/answers', '/portfolio', '/kdlite']) {
      assert.equal(resolveLinkTarget(href), 'route', `${href} should route client-side`);
    }
  });

  it('sends files to the server, not the router', () => {
    for (const href of [
      '/sales-training/docs/field-card.pdf',
      '/sales-training/guide.pdf',
      '/downloads/YuDeZign_LineGuide_2026.pdf',
      '/YuDeZign_Finishes_Catalog.pdf',
      // No extension, but cleanUrls strips ".html" — still a static file.
      '/sales-training/deck',
    ]) {
      assert.equal(resolveLinkTarget(href), 'asset', `${href} should be a document request`);
    }
  });

  it('treats other origins as external', () => {
    for (const href of ['https://youtu.be/F8x5c-6seYo', 'https://apps.apple.com/us/app/x/id1']) {
      assert.equal(resolveLinkTarget(href), 'external');
    }
  });

  it('routes every link in the payload somewhere sane', () => {
    const links = [
      ...repContent.library.training,
      ...repContent.library.repPack,
      ...repContent.library.videos,
      ...repContent.library.documents,
      ...repContent.library.siteLinks,
      ...repContent.answerKey.flatMap((entry) => entry.links ?? []),
    ].filter((link) => !link.pending);

    for (const link of links) {
      const target = resolveLinkTarget(link.href);
      // A ".pdf" that resolves to 'route' is the exact bug this guards.
      if (link.href.endsWith('.pdf')) {
        assert.equal(target, 'asset', `${link.href} would blank the portal`);
      }
    }
  });
});

describe('document viewer', () => {
  // The viewer is what an installed web app falls back to when it opens a
  // document, because standalone mode has no back button and no share menu.
  // Anything it refuses is a dead end for the reader — the exact trap it exists
  // to remove — so the allowlist has to actually cover our documents.
  it('accepts every downloadable file the public site publishes', () => {
    for (const resource of resources) {
      assert.ok(
        isViewableDocument(resource.file),
        `${resource.file} would bounce back to /downloads instead of opening`
      );
    }
  });

  it('accepts the portal documents too', () => {
    for (const href of [
      '/sales-training/docs/rep-handbook.pdf',
      '/sales-training/guide.pdf',
      // cleanUrls strips ".html", so the deck has no extension to match on.
      '/sales-training/deck',
    ]) {
      assert.ok(isViewableDocument(href), `${href} should open in the viewer`);
    }
  });

  it('refuses anything that is not a same-origin document', () => {
    for (const src of [
      null,
      '',
      // Another origin — the whole point of the check.
      'https://evil.example/phish.pdf',
      // Protocol-relative is still another origin.
      '//evil.example/phish.pdf',
      // Framing an app route would render our own UI inside our chrome.
      '/admin/login',
      '/contact',
      // API responses are never documents.
      '/api/sales/content',
    ]) {
      assert.equal(isViewableDocument(src), false, `${src} must not be framed`);
    }
  });
});

describe('cross-references', () => {
  it('resolves every objection answerKeyIds and neverSayIds', () => {
    const answerIds = new Set(repContent.answerKey.map((entry) => entry.id));
    const neverSayIds = new Set(repContent.neverSay.map((row) => row.id));

    for (const objection of repContent.objections) {
      for (const id of objection.answerKeyIds ?? []) {
        assert.ok(answerIds.has(id), `${objection.id} references unknown answer "${id}"`);
      }
      for (const id of objection.neverSayIds ?? []) {
        assert.ok(neverSayIds.has(id), `${objection.id} references unknown never-say "${id}"`);
      }
    }
  });

  it('uses absolute internal links and https external ones', () => {
    const links = [
      ...repContent.library.videos,
      ...repContent.library.documents,
      ...repContent.library.siteLinks,
      ...repContent.answerKey.flatMap((entry) => entry.links ?? []),
    ];

    assert.ok(links.length > 0, 'expected some links');

    for (const link of links) {
      // A pending item has nothing to point at yet, by design.
      if (link.pending) {
        assert.equal(link.href, '', `"${link.label}" is pending but carries an href`);
        continue;
      }
      if (link.href.startsWith('/')) continue;
      assert.ok(
        link.href.startsWith('https://'),
        `"${link.label}" is neither an absolute path nor https: ${link.href}`
      );
    }
  });

  it('has all eleven answer key sections', () => {
    const numbers = repContent.answerKeySections.map((section) => section.number).sort((a, b) => a - b);
    assert.deepEqual(numbers, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
  });
});

describe('rep / manager boundary', () => {
  it('omits the manager key entirely from a rep payload', () => {
    const payload = buildPayload('rep');
    assert.equal(payload.manager, undefined);
    assert.ok(!('manager' in payload), 'rep payload must not carry a manager key at all');
  });

  it('includes manager content for a manager', () => {
    const payload = buildPayload('manager');
    assert.ok(payload.manager, 'manager payload is missing manager content');
    assert.ok(payload.manager.docs.length > 0, 'manager content has no documents');
  });

  it('leaks no manager canary into the serialised rep payload', () => {
    // The assertion that actually matters. If a manager-only phrase can be
    // found anywhere in what a rep receives, the boundary has failed.
    const serialised = JSON.stringify(buildPayload('rep'));

    for (const canary of MANAGER_CANARIES) {
      assert.ok(
        !serialised.includes(canary),
        `rep payload contains manager-only content: "${canary}"`
      );
    }
  });

  it('keeps the canary list meaningful', () => {
    // A canary that is not in the manager payload guards nothing, and would
    // silently pass forever.
    const serialised = JSON.stringify(buildPayload('manager'));

    for (const canary of MANAGER_CANARIES) {
      assert.ok(
        serialised.includes(canary),
        `canary "${canary}" is not present in manager content — it guards nothing`
      );
    }
  });

  it('stamps a content version', () => {
    assert.match(CONTENT_VERSION, /^\d{4}-\d{2}-\d{2}\.\d+$/);
    assert.equal(buildPayload('rep').version, CONTENT_VERSION);
  });
});

describe('session tokens', () => {
  const SECRET = 'test-only-sales-secret-not-used-anywhere-real';

  /** Minimal stand-in for the bits of VercelRequest that salesAuth reads. */
  const requestWith = (token?: string) =>
    ({ cookies: token ? { [SALES_COOKIE]: token } : {} }) as never;

  const ADMIN_SECRET = 'test-only-admin-secret-not-used-anywhere-real';

  const withSecret = async (run: () => Promise<void>) => {
    const previous = { sales: process.env.SALES_JWT_SECRET, admin: process.env.JWT_SECRET };
    process.env.SALES_JWT_SECRET = SECRET;
    process.env.JWT_SECRET = ADMIN_SECRET;
    try {
      await run();
    } finally {
      process.env.SALES_JWT_SECRET = previous.sales;
      process.env.JWT_SECRET = previous.admin;
    }
  };

  /** Mimics the cookie api/admin/auth.ts issues. */
  const adminToken = (secret: string, claims: Record<string, unknown> = {}) =>
    new SignJWT({ authenticated: true, ...claims })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuedAt()
      .setExpirationTime('24h')
      .sign(new TextEncoder().encode(secret));

  const requestWithAdmin = (token: string) => ({ cookies: { admin_token: token } }) as never;

  it('round-trips a rep token', async () => {
    await withSecret(async () => {
      const token = await signSalesToken('rep');
      const session = await verifySalesRequest(requestWith(token));

      assert.ok(session, 'a freshly signed token should verify');
      assert.equal(session.role, 'rep');
      assert.ok(session.expiresAt > Date.now());
    });
  });

  it('round-trips a manager token and gives it a shorter life than a rep', async () => {
    await withSecret(async () => {
      const repSession = await verifySalesRequest(requestWith(await signSalesToken('rep')));
      const mgrSession = await verifySalesRequest(requestWith(await signSalesToken('manager')));

      assert.equal(mgrSession?.role, 'manager');
      // Reps must survive a two-day show; manager tokens carry comp data.
      assert.ok(
        (mgrSession as { expiresAt: number }).expiresAt <
          (repSession as { expiresAt: number }).expiresAt,
        'manager sessions should expire before rep sessions'
      );
    });
  });

  it('rejects a missing cookie', async () => {
    await withSecret(async () => {
      assert.equal(await verifySalesRequest(requestWith()), null);
    });
  });

  it('rejects a token signed with a different secret', async () => {
    await withSecret(async () => {
      const foreign = await new SignJWT({ role: 'manager', v: 1 })
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject('sales')
        .setIssuer('yudezign')
        .setAudience('yudezign-sales-portal')
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(new TextEncoder().encode('some-other-secret'));

      assert.equal(await verifySalesRequest(requestWith(foreign)), null);
    });
  });

  it('rejects a correctly-signed token issued for a different audience', async () => {
    // This is what stops an admin token — including one minted from the
    // fallback secret committed in api/admin/auth.ts — being replayed here.
    await withSecret(async () => {
      const wrongAudience = await new SignJWT({ role: 'manager', v: 1 })
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject('sales')
        .setIssuer('yudezign')
        .setAudience('yudezign-admin')
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(new TextEncoder().encode(SECRET));

      assert.equal(await verifySalesRequest(requestWith(wrongAudience)), null);
    });
  });

  it('rejects a token from a retired session version', async () => {
    await withSecret(async () => {
      const stale = await new SignJWT({ role: 'rep', v: 0 })
        .setProtectedHeader({ alg: 'HS256' })
        .setSubject('sales')
        .setIssuer('yudezign')
        .setAudience('yudezign-sales-portal')
        .setIssuedAt()
        .setExpirationTime('1h')
        .sign(new TextEncoder().encode(SECRET));

      assert.equal(await verifySalesRequest(requestWith(stale)), null);
    });
  });

  it('falls back to JWT_SECRET when SALES_JWT_SECRET is unset', async () => {
    const previous = { sales: process.env.SALES_JWT_SECRET, admin: process.env.JWT_SECRET };
    delete process.env.SALES_JWT_SECRET;
    process.env.JWT_SECRET = ADMIN_SECRET;
    try {
      const session = await verifySalesRequest(requestWith(await signSalesToken('rep')));
      assert.equal(session?.role, 'rep');
    } finally {
      process.env.SALES_JWT_SECRET = previous.sales;
      process.env.JWT_SECRET = previous.admin;
    }
  });

  it('throws when neither secret is set, rather than using a known default', async () => {
    const previous = { sales: process.env.SALES_JWT_SECRET, admin: process.env.JWT_SECRET };
    delete process.env.SALES_JWT_SECRET;
    delete process.env.JWT_SECRET;
    try {
      await assert.rejects(() => signSalesToken('rep'));
    } finally {
      process.env.SALES_JWT_SECRET = previous.sales;
      process.env.JWT_SECRET = previous.admin;
    }
  });

  it('accepts a live admin session, as manager', async () => {
    // "Can it just use the same admin login?" — yes, in this direction only.
    await withSecret(async () => {
      const session = await verifySalesRequest(requestWithAdmin(await adminToken(ADMIN_SECRET)));

      assert.equal(session?.role, 'manager');
      assert.equal(session?.via, 'admin');
    });
  });

  it('marks a portal login as coming from the portal', async () => {
    await withSecret(async () => {
      const session = await verifySalesRequest(requestWith(await signSalesToken('rep')));
      assert.equal(session?.via, 'sales');
    });
  });

  it('rejects an admin token signed with the wrong secret', async () => {
    await withSecret(async () => {
      const forged = await adminToken('not-the-admin-secret');
      assert.equal(await verifySalesRequest(requestWithAdmin(forged)), null);
    });
  });

  it('rejects an admin token that is not marked authenticated', async () => {
    await withSecret(async () => {
      const notAuthed = await new SignJWT({ authenticated: false })
        .setProtectedHeader({ alg: 'HS256' })
        .setIssuedAt()
        .setExpirationTime('24h')
        .sign(new TextEncoder().encode(ADMIN_SECRET));

      assert.equal(await verifySalesRequest(requestWithAdmin(notAuthed)), null);
    });
  });

  it('prefers a portal session over an admin one when both are present', async () => {
    // A rep on a shared machine must not silently inherit manager access.
    await withSecret(async () => {
      const both = {
        cookies: {
          [SALES_COOKIE]: await signSalesToken('rep'),
          admin_token: await adminToken(ADMIN_SECRET),
        },
      } as never;

      const session = await verifySalesRequest(both);
      assert.equal(session?.role, 'rep');
      assert.equal(session?.via, 'sales');
    });
  });

  it('clears the admin cookie on sign-out too', () => {
    // Otherwise the gate re-accepts admin_token immediately and "Sign out"
    // visibly does nothing.
    const cleared = clearedAdminCookie();
    assert.match(cleared, /^admin_token=;/);
    assert.match(cleared, /Path=\//);
    assert.match(cleared, /Max-Age=0/);
  });

  it('sets the cookie flags the portal depends on', async () => {
    await withSecret(async () => {
      const cookie = sessionCookie(await signSalesToken('rep'), 'rep');

      assert.match(cookie, /^sales_token=/);
      assert.match(cookie, /HttpOnly/);
      // Scoped to the API so the public site's requests don't carry it.
      assert.match(cookie, /Path=\/api\/sales/);
      // Lax, not Strict: a manager texts reps this link, and Strict would not
      // send the cookie on that first cross-site navigation.
      assert.match(cookie, /SameSite=Lax/);
      assert.match(cookie, /Max-Age=2592000/);

      assert.match(clearedCookie(), /Max-Age=0/);
    });
  });
});

describe('password to role mapping', () => {
  const withEnv = (env: Record<string, string | undefined>, run: () => void) => {
    const previous = { ...process.env };
    Object.assign(process.env, env);
    try {
      run();
    } finally {
      process.env = previous;
    }
  };

  it('maps each password to its role', () => {
    withEnv({ SALES_REP_PASSWORD: 'rep-pw', SALES_MANAGER_PASSWORD: 'mgr-pw' }, () => {
      assert.equal(roleForPassword('rep-pw'), 'rep');
      assert.equal(roleForPassword('mgr-pw'), 'manager');
      assert.equal(roleForPassword('neither'), null);
    });
  });

  it('refuses manager access when both passwords are the same', () => {
    // Otherwise a copy-paste in the Vercel dashboard silently hands every rep
    // the compensation plan.
    withEnv({ SALES_REP_PASSWORD: 'same', SALES_MANAGER_PASSWORD: 'same' }, () => {
      assert.equal(roleForPassword('same'), 'rep');
    });
  });

  it('denies everything when no password is configured', () => {
    withEnv(
      { SALES_REP_PASSWORD: undefined, SALES_MANAGER_PASSWORD: undefined, ADMIN_PASSWORD: undefined },
      () => {
        assert.equal(roleForPassword('anything'), null);
        assert.equal(roleForPassword(''), null);
      }
    );
  });

  it('falls back to ADMIN_PASSWORD when SALES_REP_PASSWORD is unset', () => {
    // Temporary arrangement — see the comment in roleForPassword.
    withEnv(
      { SALES_REP_PASSWORD: undefined, SALES_MANAGER_PASSWORD: undefined, ADMIN_PASSWORD: 'admin-pw' },
      () => {
        assert.equal(roleForPassword('admin-pw'), 'rep');
        assert.equal(roleForPassword('something-else'), null);
      }
    );
  });

  it('stops using the admin fallback once SALES_REP_PASSWORD is set', () => {
    // The fallback must not linger as a second valid password after the reps
    // get their own — that would leave the admin credential opening /sales
    // forever with nobody realising.
    withEnv({ SALES_REP_PASSWORD: 'rep-pw', ADMIN_PASSWORD: 'admin-pw' }, () => {
      assert.equal(roleForPassword('rep-pw'), 'rep');
      assert.equal(roleForPassword('admin-pw'), null);
    });
  });

  it('never lets the admin password reach the manager tier', () => {
    withEnv(
      { SALES_REP_PASSWORD: undefined, SALES_MANAGER_PASSWORD: undefined, ADMIN_PASSWORD: 'admin-pw' },
      () => {
        assert.notEqual(roleForPassword('admin-pw'), 'manager');
      }
    );
  });
});
