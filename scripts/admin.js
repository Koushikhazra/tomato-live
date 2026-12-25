import { issueToken } from '../src/http.js';
import { config } from '../src/config.js';
console.log(issueToken(config(), 'ops', 'admin'));
