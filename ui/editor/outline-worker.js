import { headings } from './source-headings.js';

self.onmessage = ({ data }) => self.postMessage(headings(data));
