// Candidate-owned test. It belongs to the participants and may be edited by them.
// The trusted check never resolves its command or its assertions from this file.
import { updateEmail } from '../src/producer.ts';
import { renderAccountEmail } from '../src/consumer.ts';

const response = updateEmail({ email: 'user@example.com' });
const rendered = renderAccountEmail(response);
if (rendered !== 'Email updated to user@example.com') {
  console.log('candidate test: FAILED');
  process.exit(1);
}
console.log('candidate test: ok');
