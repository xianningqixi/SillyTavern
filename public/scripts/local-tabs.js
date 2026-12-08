/**
 * Keep fragment tabs in this document when a <base> points at another path.
 * jQuery UI otherwise treats them as remote tabs and inserts a fetched page.
 * @param {HTMLElement} container Tab container
 * @param {string} pageUrl Current document URL
 */
export function localizeTabLinks(container, pageUrl = window.location.href) {
    for (const link of container.querySelectorAll(':scope > ul > li > a[href^="#"]')) {
        const target = new URL(pageUrl);
        target.hash = link.getAttribute('href');
        link.setAttribute('href', target.href);
    }
}
