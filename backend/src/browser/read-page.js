// Runs inside the Ribit page via page.evaluate. Plain JavaScript on purpose:
// TypeScript helpers injected by the compiler do not exist in the page.
// It only reads the DOM. It never clicks, types or submits anything.
//
// arg.mode:
//   "collect"  -> every form field, label/value pair, tab and step on the page
//   "read"     -> the value of the element matching arg.selector
(arg) => {
  const clean = (text) => String(text ?? '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim();

  const isVisible = (el) => {
    const rect = el.getBoundingClientRect();
    const style = getComputedStyle(el);
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none';
  };

  const isUnique = (selector) => {
    try {
      return document.querySelectorAll(selector).length === 1;
    } catch {
      return false;
    }
  };

  // Auto-generated ids (React useId, Radix, MUI, Headless UI) change between
  // page loads, so they are never offered as selectors.
  const isStableId = (id) => id && !/^[:\d]|:r[0-9a-z]+:|radix|headlessui|mui-|react-select|^[a-f0-9-]{20,}$/i.test(id);

  // Selectors that identify this element, most stable first. Only selectors
  // that match exactly one element on the page are returned.
  const selectorsFor = (el) => {
    const candidates = [];
    const tag = el.tagName.toLowerCase();
    for (const attr of ['data-testid', 'data-test', 'data-cy', 'data-qa']) {
      const value = el.getAttribute(attr);
      if (value) candidates.push(`[${attr}="${CSS.escape(value)}"]`);
    }
    const name = el.getAttribute('name');
    if (name) candidates.push(`${tag}[name="${CSS.escape(name)}"]`);
    const ariaLabel = el.getAttribute('aria-label');
    if (ariaLabel) candidates.push(`${tag}[aria-label="${CSS.escape(ariaLabel)}"]`);
    if (isStableId(el.id)) candidates.push(`#${CSS.escape(el.id)}`);
    return candidates.filter(isUnique);
  };

  const textOf = (el) => clean(el.innerText || el.textContent);

  // The visible label of a form field: <label for>, wrapping <label>,
  // aria-labelledby, aria-label, then the nearest label-like element in the
  // surrounding markup.
  const labelFor = (el) => {
    if (el.labels && el.labels.length) {
      const text = textOf(el.labels[0]);
      if (text) return { label: text, source: 'label' };
    }
    const labelledBy = el.getAttribute('aria-labelledby');
    if (labelledBy) {
      const text = clean(labelledBy.split(/\s+/).map((id) => document.getElementById(id)).filter(Boolean).map(textOf).join(' '));
      if (text) return { label: text, source: 'aria-labelledby' };
    }
    const ariaLabel = clean(el.getAttribute('aria-label'));
    if (ariaLabel) return { label: ariaLabel, source: 'aria-label' };

    let node = el.parentElement;
    for (let depth = 0; node && depth < 4; depth += 1, node = node.parentElement) {
      const candidate = [...node.querySelectorAll('label, legend, [class*="label" i], [class*="Label"]')]
        .find((labelEl) => !labelEl.contains(el) && textOf(labelEl) && textOf(labelEl).length <= 80);
      if (candidate) return { label: textOf(candidate), source: 'nearby' };
    }
    const placeholder = clean(el.getAttribute('placeholder'));
    if (placeholder) return { label: placeholder, source: 'placeholder' };
    return { label: '', source: 'none' };
  };

  // The value a person sees in the field.
  const valueOf = (el) => {
    const tag = el.tagName.toLowerCase();
    const type = (el.getAttribute('type') || '').toLowerCase();
    if (tag === 'input' && (type === 'checkbox' || type === 'radio')) return el.checked ? 'true' : 'false';
    if (el.getAttribute('role') === 'switch' || el.getAttribute('role') === 'checkbox') {
      return el.getAttribute('aria-checked') === 'true' ? 'true' : 'false';
    }
    if (tag === 'select') {
      return clean([...el.selectedOptions].map((option) => option.textContent).join(', '));
    }
    if (tag === 'input' || tag === 'textarea') {
      if (clean(el.value)) return clean(el.value);
      // Custom selects (react-select and similar) keep the chosen value in a
      // sibling element and leave the search input empty.
      const wrapper = el.closest('[class*="container" i], [class*="control" i], [class*="select" i]');
      const shown = wrapper && wrapper.querySelector('[class*="singleValue" i], [class*="single-value" i], [class*="multiValue" i], [class*="selected" i]');
      return shown ? textOf(shown) : '';
    }
    return textOf(el);
  };

  const describeField = (el) => {
    const { label, source } = labelFor(el);
    return {
      label,
      labelSource: source,
      value: valueOf(el),
      element: el.tagName.toLowerCase(),
      type: el.getAttribute('type') || el.getAttribute('role') || '',
      disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true' || el.readOnly),
      selectors: selectorsFor(el)
    };
  };

  if (arg.mode === 'read') {
    const matches = [...document.querySelectorAll(arg.selector)];
    if (!matches.length) return { found: false, count: 0 };
    return { found: true, count: matches.length, value: valueOf(matches[0]) };
  }

  const fieldSelector = [
    'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="file"])',
    'select',
    'textarea',
    '[contenteditable="true"]',
    '[role="combobox"]:not(input)',
    '[role="switch"]',
    '[role="checkbox"]:not(input)',
    '[role="textbox"]:not(input):not(textarea)'
  ].join(', ');
  const fields = [...document.querySelectorAll(fieldSelector)].filter(isVisible).map(describeField);

  // Read-only "label: value" displays (summary and review pages).
  const pairs = [];
  document.querySelectorAll('dl').forEach((dl) => {
    dl.querySelectorAll('dt').forEach((dt) => {
      const dd = dt.nextElementSibling;
      if (dd && dd.tagName.toLowerCase() === 'dd' && isVisible(dt)) pairs.push({ label: textOf(dt), value: textOf(dd), kind: 'dt/dd' });
    });
  });
  document.querySelectorAll('tr').forEach((row) => {
    const cells = [...row.children].filter((cell) => /^(th|td)$/i.test(cell.tagName));
    if (cells.length === 2 && isVisible(row)) pairs.push({ label: textOf(cells[0]), value: textOf(cells[1]), kind: 'table row' });
  });

  const tabs = [...document.querySelectorAll('[role="tab"]')].filter(isVisible).map((tab) => ({
    name: textOf(tab),
    selected: tab.getAttribute('aria-selected') === 'true'
  }));

  // Wizard steps. Links are recorded with their address so they can be
  // visited by URL; other step elements are only listed, never clicked.
  const steps = [...document.querySelectorAll('[aria-current="step"], [class*="step" i] a, [class*="step" i] button, nav a[href]')]
    .filter((el) => isVisible(el) && textOf(el) && textOf(el).length <= 60)
    .map((el) => ({
      name: textOf(el),
      current: el.getAttribute('aria-current') === 'step' || el.getAttribute('aria-current') === 'page',
      href: el.tagName.toLowerCase() === 'a' ? el.href : null
    }));

  return {
    url: location.href,
    title: document.title,
    headings: [...document.querySelectorAll('h1, h2, h3')].filter(isVisible).map(textOf).filter(Boolean).slice(0, 20),
    fields,
    pairs: pairs.filter((pair) => pair.label),
    tabs,
    steps
  };
}
