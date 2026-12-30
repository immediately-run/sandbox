// parcel-resolver-served-files.cjs — leaves an address under `/fonts/` in a document as it is.
//
// `static/` is copied into the build as it is (parcel-reporter-static-files-copy), so
// `/fonts/brand.css` is there under that name. Parcel would look for the file next to the
// sources instead, and give it a name that changes with every build.
const { Resolver } = require('@parcel/plugin');

module.exports = new Resolver({
  async resolve({ dependency, specifier }) {
    const served = dependency.specifierType === 'url' && specifier.startsWith('/fonts/');
    return served ? { isExcluded: true } : null;
  },
});
