import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { getFileDiff, hasAddedLineContaining, loadPatch } from '../helpers/patch-parser.ts';

const PATCH_NAME = '04-userscript-and-csp.patch';

describe(PATCH_NAME, () => {
  test('owns solely shell.cc and Blink content_security_policy.cc', () => {
    const patch = loadPatch(PATCH_NAME);
    assert.deepEqual([...patch.files.keys()].sort(), [
      'cobalt/shell/browser/shell.cc',
      'third_party/blink/renderer/core/frame/csp/content_security_policy.cc',
    ]);
  });

  test('[CP-04-01] mmaps assets/userscript.js into a single UTF-16 NoDestructor buffer injected at DocumentStart', () => {
    const shellCc = getFileDiff(loadPatch(PATCH_NAME), 'cobalt/shell/browser/shell.cc');
    assert.equal(hasAddedLineContaining(shellCc, 'base::android::OpenApkAsset("assets/userscript.js"'), true);
    assert.equal(hasAddedLineContaining(shellCc, 'base::MemoryMappedFile mapped;'), true);
    assert.equal(hasAddedLineContaining(shellCc, 'base::NoDestructor<std::u16string> kCachedUserScript'), true);
    assert.equal(hasAddedLineContaining(shellCc, 'base::NoDestructor<std::string>'), false);
    assert.equal(hasAddedLineContaining(shellCc, '{"https://youtube.com", "https://*.youtube.com"}'), true);
    assert.equal(hasAddedLineContaining(shellCc, 'js_communication_host_->AddDocumentStartJavaScript('), true);
  });

  test('[CP-04-02] allowlists HTTPS SponsorBlock, ReturnYouTubeDislike, AiSList, and DeArrow hosts in Blink CSP', () => {
    const cspCc = getFileDiff(
      loadPatch(PATCH_NAME),
      'third_party/blink/renderer/core/frame/csp/content_security_policy.cc'
    );
    assert.equal(hasAddedLineContaining(cspCc, 'if (url.ProtocolIs("https")) {'), true);
    assert.equal(hasAddedLineContaining(cspCc, 'CSPDirectiveName::ConnectSrc'), true);
    assert.equal(hasAddedLineContaining(cspCc, 'host == "sponsor.ajay.app"'), true);
    assert.equal(hasAddedLineContaining(cspCc, 'host == "returnyoutubedislikeapi.com"'), true);
    // AiSList lists are fetched from raw.githubusercontent.com; without it the
    // fetch is CSP-blocked and the AI badges never populate.
    assert.equal(hasAddedLineContaining(cspCc, 'host == "raw.githubusercontent.com"'), true);
    assert.equal(hasAddedLineContaining(cspCc, 'CSPDirectiveName::ImgSrc'), true);
    assert.equal(hasAddedLineContaining(cspCc, 'host == "dearrow-thumb.ajay.app"'), true);
  });
});
