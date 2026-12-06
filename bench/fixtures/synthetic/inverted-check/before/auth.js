export function canEdit(user, doc) {
  return user.id === doc.ownerId;
}
