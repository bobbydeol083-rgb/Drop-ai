/* Drop AI — Animate round-trip SPIKE panel (Windows verification only).
 * Copyright by Dork Industry.
 *
 * On load (and on Re-run), evalScripts __dropai.getDocumentInfo() through
 * CSInterface and displays the raw result. No relay, no WebSocket — this
 * isolates the CEP -> JSFL bridge from everything else.
 */
(function () {
  var cs = new CSInterface();
  var out = document.getElementById('out');

  function show(text, cls) {
    out.textContent = text;
    out.className = cls || '';
  }

  function run() {
    show('Running __dropai.getDocumentInfo()…');
    try {
      cs.evalScript('__dropai.getDocumentInfo()', function (res) {
        var pretty = String(res);
        try {
          var parsed = JSON.parse(res);
          pretty = JSON.stringify(parsed, null, 2);
          show(pretty, parsed && parsed.error ? 'err' : 'ok');
        } catch (e) {
          show('NON-JSON RESULT:\n' + pretty, 'err');
        }
      });
    } catch (e) {
      show('evalScript threw: ' + e, 'err');
    }
  }

  document.getElementById('rerun').addEventListener('click', run);
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', run);
  } else {
    run();
  }
})();
