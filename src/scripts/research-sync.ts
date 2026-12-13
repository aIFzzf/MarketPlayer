import 'dotenv/config';
import { ResearchWarehouse } from '../services/research/warehouse';

new ResearchWarehouse().sync().then(report => {
  console.log(JSON.stringify(report));
  if (report.failed.length) process.exitCode = 1;
}).catch(error => {
  console.error('Research archive failed', error.message);
  process.exitCode = 1;
});
