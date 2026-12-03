/** @type {import('ts-jest').JestConfigWithTsJest} */
module.exports = {
  testEnvironment: 'jsdom',
  transform: {
    // Tests run on Node, so they may use newer built-ins than the shipped ES5 bundle.
    '^.+\\.tsx?$': ['ts-jest', { tsconfig: { lib: ['es2022', 'dom'] } }],
  },
};
