import Head from 'next/head';
import ThesisMonitor from '../src/ThesisMonitor';

export default function Home() {
  return (
    <>
      <Head>
        <title>Thesis Monitor</title>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <link
          href="https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;700&display=swap"
          rel="stylesheet"
        />
      </Head>
      <ThesisMonitor />
    </>
  );
}
