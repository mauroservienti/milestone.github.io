// Adds a "#" link to every post heading that has an id (kramdown generates
// them), so readers can copy a link to a section. Shown on hover or focus.
(function () {
  'use strict';

  function addAnchors() {
    var headings = document.querySelectorAll('.post-content h2[id], .post-content h3[id], .post-content h4[id]');
    headings.forEach(function (heading) {
      var anchor = document.createElement('a');
      anchor.className = 'heading-anchor';
      anchor.href = '#' + heading.id;
      anchor.setAttribute('aria-label', 'Link to this section: ' + heading.textContent);
      anchor.textContent = '#';
      heading.appendChild(anchor);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', addAnchors);
  } else {
    addAnchors();
  }
})();
