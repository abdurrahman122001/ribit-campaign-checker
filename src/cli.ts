import { check, inspect, login } from './commands.js';

const USAGE = `Usage:
  npm run login                       Log in to Ribit in a visible browser and save the session
  npm run inspect -- <campaign url>   List the fields and values on a campaign page
                     [--headed]       (show the browser while inspecting)
  npm run check                       Check every campaign in campaigns.csv
  npm run check -- "<campaign name>"  Check one campaign`;

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case 'login':
      return login();
    case 'inspect': {
      const url = args.find((arg) => !arg.startsWith('--'));
      if (!url) throw new Error(`Give the campaign URL.\n\n${USAGE}`);
      return inspect(url, { headed: args.includes('--headed') });
    }
    case 'check':
      return check(args.join(' ').trim() || undefined);
    default:
      console.log(USAGE);
      process.exitCode = command ? 1 : 0;
  }
}

main().catch((error: Error) => {
  if (error.name === 'LoginExpiredError') {
    console.error(`\nSTOPPED: ${error.message}`);
    process.exitCode = 2;
    return;
  }
  console.error(`\nError: ${error.message}`);
  process.exitCode = 1;
});
