export function getServerSideProps({ query }) {
  return { props: { value: typeof query.value === 'string' ? query.value : '' } };
}

export default function Index({ value }) {
  return <p id="request-value">{value}</p>;
}
