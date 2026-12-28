export function repositoryIdentity(url: string) {
  return url.replace(/^git@([^:]+):/, 'https://$1/').replace(/^ssh:\/\/git@/, 'https://').replace(/\.git\/?$/, '').replace(/\/$/, '')
}

export function sameRepositorySource(left: string, right: string) {
  return repositoryIdentity(left) === repositoryIdentity(right)
}
