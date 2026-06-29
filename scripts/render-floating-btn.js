const fs = require('fs');
let c = fs.readFileSync('src/renderer/src/App.tsx', 'utf8');

// Find the last 'return (' in the file (the App component's return)
const matches = [...c.matchAll(/return \(/g)];
if (matches.length > 0) {
  const lastReturn = matches[matches.length - 1];
  const returnIdx = lastReturn.index;
  // Find the matching closing ')'
  let depth = 1;
  let i = returnIdx + 8; // skip 'return ('
  while (i < c.length && depth > 0) {
    if (c[i] === '(') depth++;
    else if (c[i] === ')') depth--;
    i++;
  }
  // Insert before the closing ')'
  const insertAt = i - 1;
  c = c.slice(0, insertAt) + '\n      <AddFriendFloatingBtn />' + c.slice(insertAt);
  fs.writeFileSync('src/renderer/src/App.tsx', c, 'utf8');
  console.log('AddFriendFloatingBtn rendered at position', insertAt);
} else {
  console.log('Could not find return statement');
}
