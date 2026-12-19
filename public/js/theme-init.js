'use strict';
(function () {
  try {
    var saved = localStorage.getItem('lenen-theme');
    var theme = saved || (window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    document.documentElement.dataset.theme = theme;
    if (theme === 'dark') document.documentElement.classList.add('dark');
  } catch (e) {}
})();
