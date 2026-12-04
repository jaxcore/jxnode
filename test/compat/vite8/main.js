import { label } from './label.js';

const button = document.querySelector('#count');
let count = 0;
button.textContent = label(count);
button.addEventListener('click', () => { button.textContent = label(++count); });
