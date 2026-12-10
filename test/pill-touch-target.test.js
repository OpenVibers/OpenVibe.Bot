'use strict';
// A pill that is a link hits at 44 px on a touch screen and keeps its look (12-09, UI note #424: the robot page's model
// link hit at 266 x 27).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'directory.css'), 'utf8');
assert.match(css, /@media \(pointer: coarse\) \{ a\.dir-pill \{ position: relative; \} a\.dir-pill::after \{ content: ""; position: absolute; inset: -10px -2px; \} \}/);
console.log('pill-touch-target: a link pill hits at 44 px on a touch screen: passed');
