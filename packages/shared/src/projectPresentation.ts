export function formatProjectDisplayName(name: string, capitalize: boolean) {
  return capitalize ? name.replace(/^\p{Ll}/u, (letter) => letter.toUpperCase()) : name;
}
