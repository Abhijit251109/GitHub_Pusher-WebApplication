export function preservePrivateRepositoryConsent(requested, previouslyGranted) {
  return requested === true || previouslyGranted === true;
}
