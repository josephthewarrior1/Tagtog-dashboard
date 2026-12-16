'use strict';
// Keep local Next.js previews independent from Google Fonts.
module.exports = new Proxy({}, {get:()=> '@font-face {font-family: "Inter"; font-weight: 100 900; font-style: normal; font-display: swap; src: local("Inter"), local("Segoe UI"), local("Arial");}'});
