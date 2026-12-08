import { $, loadData } from '../common.js';

const d = await loadData();
$('mTbill').textContent = `${d.tbill3m.rate}% on ${d.tbill3m.date}`;
