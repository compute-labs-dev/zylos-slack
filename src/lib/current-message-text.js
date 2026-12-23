// Raw names and filenames can contain strings that look like entities.
export function escapeRawText(text) {
  return escapeAngles(text.replace(/&/g, '&amp;'));
}

// Slack encodes these three entities in message text. Context can also
// contain labels we've already escaped, so preserve those entities.
export function escapeSlackText(text) {
  return escapeAngles(text.replace(/&(?!(?:amp|lt|gt);)/g, '&amp;'));
}

const SLACK_MARKUP = /(<(?:[@#]|!(?:here|channel|everyone|subteam\^|date\^)|https?:\/\/|mailto:)[^<>]*>)/;

// Like escapeSlackText, but keeps Slack's own mentions and links, which the
// agent reads as addressing and task identity. For text read back from Slack
// (bot attachments and blocks included), which is not always escaped.
export function escapeSlackMarkupText(text) {
  return text.split(SLACK_MARKUP)
    .map((part, index) => (index % 2 ? part : escapeSlackText(part)))
    .join('');
}

function escapeAngles(text) {
  return text.replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function formatContextLine(name, text) {
  return `${escapeRawText(name)}: ${escapeSlackText(text)}`;
}
