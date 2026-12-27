import StoryPage from '@/components/StoryPage';

export const metadata = {
  title: 'Story Intelligence — The Meridian Brief',
};

export default async function Page({ params, searchParams }) {
  const [{ id }, { edition }] = await Promise.all([params, searchParams]);
  return <StoryPage id={id} editionHint={edition === 'finance' ? 'finance' : 'geopolitics'} />;
}
