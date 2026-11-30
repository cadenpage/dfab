export const localShorts = {
  identity: 'bdbc8618-2e50-43ad-a247-78ebb783a18e',
  title: 'Shorts',
  filename: 'shorts.sloper',
  path: 'local-designs/elastic-shorts.sloper',
  endpoint: '/_dfab/linked-design/elastic-shorts',
  editor: '/_dfab/opensloper/',
  header: 'X-DFAB-Linked-Design',
}

export function matchesLocalShorts(source: string): boolean {
  try {
    const design = JSON.parse(source)
    return design?.identity === localShorts.identity && design.format === 'pattern' &&
      Number.isInteger(design.version) && Array.isArray(design.objects) &&
      design.objects.some((object: { type?: string } | null) => object?.type === 'piece')
  } catch { return false }
}
