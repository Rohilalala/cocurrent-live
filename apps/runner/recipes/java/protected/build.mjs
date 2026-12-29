// The operator's build. javac gets every file as an argument of its own, with no shell between: a
// saved name with a space in it cannot turn into an option. Each path begins with its folder.
import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

function javac(out, classpath, folder) {
  const sources = readdirSync(folder, { recursive: true }).filter((name) => name.endsWith('.java'))
    .map((name) => `${folder}/${name}`);
  execFileSync('javac', ['-proc:none', '-d', out, '-cp', classpath, ...sources], { stdio: 'inherit' });
}

javac('out/main', 'out/main', 'src');
javac('out/test', '/opt/junit.jar:out/main', 'test');
